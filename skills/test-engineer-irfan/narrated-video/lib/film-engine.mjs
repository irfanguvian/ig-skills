// Films one planned UI flow: one recorded browser context per actor, a voice line and caption per step,
// highlighted screenshots, then one narrated mp4 per actor. The project passes its browser, login and settings.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { checkNarratedVideo, mergeNarratedVideo } from './merge.mjs';
import { buildCaptionTranscript, checkLearningSources, getCaptionText, getClosingLine, getCuesForActor, getHoldMs, getSpokenText, validateNarratedPlan } from './narration.mjs';
import { assertBaseUrlAllowed } from './settings.mjs';
import { createVoiceClip, createVoiceClips, getMediaDurationMs } from './voice.mjs';

const runFile = promisify(execFile);
const CAPTION_ID = 'film-caption';
const HIGHLIGHT_CLASS = 'film-highlight';
const REVIEW_WIDTHS = [1440, 768, 412];
// Fail fast: a stuck action must not put 30 s of dead air on the video.
const ACTION_TIMEOUT_MS = 10000;
const MEASURE_MS = 2000;
// A banner behind an app dialog cannot be clicked: give up fast instead of waiting 30 s on video.
const BANNER_CLICK_MS = 1500;

function getSlugOfText(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function getHeightForWidth(width) {
  if (width >= 1024) return 900;
  if (width >= 600) return 1024;
  return 915;
}

function formatVideoClock(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  return `${String(Math.floor(totalSeconds / 60)).padStart(2, '0')}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function getNextPlanRow(plan, stepsDone, title) {
  const row = plan[stepsDone];
  if (!row) throw new Error(`Step "${title}" is not in the plan (the plan has ${plan.length} steps)`);
  if (row.step !== title) throw new Error(`Step ${stepsDone + 1} should be "${row.step}" by the plan, got "${title}"`);
  return row;
}

function getMissedPlanSteps(plan, stepsDone) {
  return plan.slice(stepsDone).map((row) => row.step);
}

function formatFinding(finding) {
  return `${finding.kind.toUpperCase()} at step ${finding.step || '-'}: ${finding.name} (${finding.error})`;
}

function getFirstLineOfError(error) {
  return String(error?.message || error).split('\n')[0];
}

// Narration pacing, not a test wait: the step stays on screen until its voice line and the gap are over.
// Nothing on the page changes while the voice speaks, so there is no state to wait on.
function waitForMs(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// The caption lives in a closed shadow root, so a flow's text locator can never match it.
// Line 1 is what the voice says, line 2 (smaller) what the reviewer should see.
async function showCaption(page, lines) {
  await page.evaluate(({ id, caption }) => {
    let host = document.getElementById(id);
    if (!host) {
      host = document.createElement('div');
      host.id = id;
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;pointer-events:none';
      const bar = document.createElement('div');
      bar.style.cssText = 'padding:10px 16px;background:rgba(17,17,17,.88);color:#fff;font:600 15px/1.4 system-ui,sans-serif';
      const spokenLine = document.createElement('div');
      const expectedLine = document.createElement('div');
      expectedLine.style.cssText = 'font-weight:400;font-size:13px;opacity:.85';
      bar.append(spokenLine, expectedLine);
      host.attachShadow({ mode: 'closed' }).appendChild(bar);
      host.setFilmCaption = (value) => {
        spokenLine.textContent = value.spoken;
        expectedLine.textContent = value.expected;
      };
      document.body.appendChild(host);
    }
    host.setFilmCaption(caption);
  }, { id: CAPTION_ID, caption: lines }).catch(() => {});
}

async function setCaptionVisible(page, visible) {
  await page.evaluate(({ id, show }) => {
    const bar = document.getElementById(id);
    if (bar) bar.style.display = show ? 'block' : 'none';
  }, { id: CAPTION_ID, show: visible }).catch(() => {});
}

// Waits until the target stops moving (dialogs animate in), so the red box sits on its final place.
// Scrolls only when the target is off screen.
async function getSettledBox(page, target) {
  await target.waitFor({ state: 'visible' });
  let box = await target.boundingBox({ timeout: MEASURE_MS });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await page.waitForTimeout(100);
    const next = await target.boundingBox({ timeout: MEASURE_MS }).catch(() => null);
    if (!next) throw new Error('Highlight target left the page while it was being measured');
    const still = box && Math.abs(next.x - box.x) < 1 && Math.abs(next.y - box.y) < 1 && Math.abs(next.width - box.width) < 1 && Math.abs(next.height - box.height) < 1;
    box = next;
    if (still) break;
  }
  const view = page.viewportSize();
  const onScreen = box.y >= 0 && box.x >= 0 && box.y + box.height <= view.height && box.x + box.width <= view.width;
  if (!onScreen) {
    await target.scrollIntoViewIfNeeded();
    box = await target.boundingBox();
  }
  if (!box) throw new Error('Highlight target is not visible on the page');
  return box;
}

// Draws boxes over the page without touching layout; returns how many were drawn.
async function drawHighlights(page, locators) {
  let drawn = 0;
  for (const locator of locators) {
    const box = await getSettledBox(page, locator.first());
    await page.evaluate(({ className, rect }) => {
      const frame = document.createElement('div');
      frame.className = className;
      frame.style.cssText = `position:absolute;left:${rect.x + window.scrollX - 4}px;top:${rect.y + window.scrollY - 4}px;width:${rect.width + 8}px;height:${rect.height + 8}px;border:3px solid #e11d48;border-radius:6px;box-shadow:0 0 0 3px rgba(225,29,72,.25);z-index:2147483646;pointer-events:none;box-sizing:border-box`;
      document.body.appendChild(frame);
    }, { className: HIGHLIGHT_CLASS, rect: box });
    drawn += 1;
  }
  return drawn;
}

async function clearHighlights(page) {
  await page.evaluate((className) => document.querySelectorAll(`.${className}`).forEach((node) => node.remove()), HIGHLIGHT_CLASS).catch(() => {});
}

async function isAppDialogOpen(page, bannerButtons) {
  let dialogs = page.locator('[role="dialog"]');
  for (const name of bannerButtons) dialogs = dialogs.filter({ hasNot: page.getByRole('button', { name, exact: true }) });
  return dialogs.first().isVisible().catch(() => false);
}

// Real clicks on the project's banner buttons. The flow calls this itself, at a planned moment.
// A banner behind an open app dialog cannot be clicked: skip it instead of stalling the film.
async function closeAppBanners(page, bannerButtons) {
  if (await isAppDialogOpen(page, bannerButtons)) return;
  for (const name of bannerButtons) {
    const button = page.getByRole('button', { name, exact: true });
    if (await button.isVisible().catch(() => false)) await button.click({ timeout: BANNER_CLICK_MS }).catch(() => {});
  }
}

async function convertVideoToMp4(webmPath) {
  const mp4Path = webmPath.replace(/\.webm$/, '.mp4');
  try {
    await runFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', webmPath, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '28', '-movflags', '+faststart', '-an', mp4Path]);
    return mp4Path;
  } catch {
    return null;
  }
}

function getLocalClockText(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Errors thrown before the browser opens (plan, sources, host, voice) are marked, so a caller can exit 2.
function markErrorsAsBeforeFilming(run) {
  try {
    return run();
  } catch (error) {
    error.beforeFilming = true;
    throw error;
  }
}

// One actor's mp4 + its step voice lines + the closing line → `<name>-narrated.mp4` (+ `.srt`) with subtitles.
async function mergeActorNarration(actor, { outDir, outName, closing, gapMs }) {
  const videoMs = actor.filmedMs;
  const clips = actor.steps.map((item) => ({ file: path.resolve(outDir, item.voice), atMs: item.atMs }));
  // A failed film ends early: the closing line waits until the last step's line is over, so they never overlap.
  const closingAtMs = Math.max(videoMs, ...actor.steps.map((item) => item.atMs + (item.clipMs || 0) + gapMs));
  const closingCue = { startMs: closingAtMs, endMs: closingAtMs + closing.clipMs + gapMs, text: closing.text };
  const cues = [...getCuesForActor(actor.steps.map(({ atMs, spoken }) => ({ atMs, spoken })), closingAtMs), closingCue];
  const out = path.join(outDir, outName);
  await mergeNarratedVideo({ video: path.join(outDir, actor.videoMp4), videoMs, clips, closing: { file: closing.file, atMs: closingAtMs, clipMs: closing.clipMs }, cues, out });
  const stepCues = cues.map((cue, index) => ({ ...cue, step: actor.steps[index] ? { title: actor.steps[index].title, expected: actor.steps[index].expected, source: actor.steps[index].source } : null }));
  return { file: outName, srt: outName.replace(/\.mp4$/, '.srt'), check: await checkNarratedVideo(out), cues: stepCues };
}

// The merged file must carry video, voice and captions, and be long enough for the closing line.
function getNarratedCheckProblem(check, minimumMs) {
  const missing = [['video', check.hasVideo], ['audio', check.hasAudio], ['subtitle', check.hasSubtitles]].filter(([, present]) => !present).map(([name]) => name);
  if (missing.length) return `Narrated video has no ${missing.join(', ')} track`;
  if (!Number.isFinite(check.durationMs)) return 'Narrated video length is unknown';
  if (check.durationMs < minimumMs) return `Narrated video is ${check.durationMs} ms, shorter than the ${minimumMs} ms it needs`;
  return null;
}

function writeEvidenceFragment(outDir, result) {
  const rows = result.actors.map((actor) => {
    const steps = actor.steps.map((step) => `<li><code>${formatVideoClock(step.atMs)}</code> ${escapeHtml(step.title)} <em>Expected: ${escapeHtml(step.expected)}</em><br>Why: ${escapeHtml(step.why)} <small>(source: ${escapeHtml(step.source)})</small></li>`).join('');
    const shots = actor.shots.map((shot) => `<figure><img src="${escapeHtml(shot.file)}" alt="${escapeHtml(shot.name)}" style="max-width:100%"><figcaption>${escapeHtml(shot.name)}${shot.highlighted ? ' (checked area in the red box)' : ''}</figcaption></figure>`).join('');
    const narrationError = actor.narratedError ? `<p><b>Narration failed:</b> ${escapeHtml(actor.narratedError)}</p>` : '';
    return `<section><h3>${escapeHtml(actor.label)}</h3><video controls preload="metadata" src="${escapeHtml(actor.video || '')}" style="max-width:100%"></video>${narrationError}<ol>${steps}</ol>${shots}</section>`;
  });
  const findings = (result.findings || []).map((item) => `<li><b>${escapeHtml(item.kind)}</b> ${escapeHtml(item.actor)} at <code>${formatVideoClock(item.atMs)}</code>, step "${escapeHtml(item.step || '-')}": ${escapeHtml(item.name)} (${escapeHtml(item.error)})${item.shot ? `<br><img src="${escapeHtml(item.shot)}" alt="${escapeHtml(item.name)}" style="max-width:100%">` : ''}</li>`).join('');
  const findingsBlock = findings ? `<section><h3>Findings</h3><ol>${findings}</ol></section>` : '';
  writeFileSync(path.join(outDir, 'evidence.html'), `<!-- paste into the lavish page; paths are relative to this folder -->\n${findingsBlock}\n${rows.join('\n')}\n`);
}

// project: { chromium, getLoginStateFile, bannerButtons, defaultBaseUrl, baseUrlEnvName, settings }.
export async function filmFlow(flow, options = {}, project = {}) {
  const { chromium, getLoginStateFile, bannerButtons = [], defaultBaseUrl, baseUrlEnvName, settings } = project;
  let plan;
  let baseUrl;
  markErrorsAsBeforeFilming(() => {
    plan = validateNarratedPlan(flow.plan);
    checkLearningSources(plan, settings.repoDir);
    baseUrl = options.baseUrl || flow.baseUrl || (baseUrlEnvName && process.env[baseUrlEnvName]) || defaultBaseUrl;
    assertBaseUrlAllowed(settings, baseUrl);
    if (!getSlugOfText(flow.name)) throw new Error('The flow needs a name with letters or digits (it names the output folder)');
  });

  const rehearse = Boolean(options.rehearse);
  let stepsDone = 0;
  const width = options.width || 1440;
  const viewport = { width, height: getHeightForWidth(width) };
  const flowName = getSlugOfText(flow.name);
  const outDir = path.resolve(options.outDir || path.join('out', flowName));
  const shotDir = path.join(outDir, 'shots');
  const voiceDir = path.join(outDir, 'voice');
  const rawVideoDir = path.join(outDir, '.raw-video');
  const authDir = path.resolve(options.authDir || '.auth');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(shotDir, { recursive: true });

  // The voice is made before the browser opens, so every step knows how long its line is.
  let voiceClips = [];
  if (!rehearse) {
    mkdirSync(voiceDir, { recursive: true });
    voiceClips = await createVoiceClips(plan, voiceDir, settings).catch((error) => markErrorsAsBeforeFilming(() => { throw error; }));
    if (voiceClips?.length !== plan.length) markErrorsAsBeforeFilming(() => { throw new Error(`Expected ${plan.length} voice clips, got ${voiceClips?.length ?? 0}`); });
  }

  // A rehearsal is not recorded and runs at full speed: it proves the plan before the film.
  const browser = await chromium.launch({ headless: rehearse || Boolean(options.headless), slowMo: rehearse ? 0 : (options.slowMo ?? 120) });
  const actors = [];
  let shotCount = 0;
  let failure = null;
  // The step whose voice line is playing now, across all actors.
  let speakingStep = null;

  const holdForVoiceLine = async () => {
    if (rehearse || !speakingStep) return;
    await waitForMs(getHoldMs({ stepStartMs: speakingStep.startedAt, clipMs: speakingStep.clipMs, gapMs: settings.gapMs, nowMs: Date.now() }));
  };

  // An actor is one person in the flow: own login, own recorded page, own video.
  // Before-shots taken off camera during a signup (role pick, email), red box on the control used.
  const takeLoginShot = (label) => async (loginPage, name, target) => {
    shotCount += 1;
    const file = path.join('shots', `${String(shotCount).padStart(2, '0')}-${getSlugOfText(label)}-${getSlugOfText(name)}.png`);
    const drawn = target ? await drawHighlights(loginPage, [target]).catch(() => 0) : 0;
    await loginPage.screenshot({ path: path.join(outDir, file) });
    await clearHighlights(loginPage);
    signupShots.push({ label, name, file, highlighted: drawn > 0 });
  };
  const signupShots = [];
  const findings = [];

  async function createActor(email, label = email ? email.split('@')[0] : 'guest', actorOptions = {}) {
    const contextOptions = rehearse ? { viewport } : { viewport, recordVideo: { dir: rawVideoDir, size: viewport } };
    let reusedLogin = null;
    let landedOn = null;
    if (email) {
      const login = await getLoginStateFile({ browser, baseUrl, email, authDir, freshLogin: options.freshLogin, signup: actorOptions.signup || null, beforeShots: takeLoginShot(label) });
      contextOptions.storageState = login.authFile;
      reusedLogin = login.reused;
      landedOn = login.landedOn || null;
    }
    const context = await browser.newContext({ ...contextOptions, baseURL: baseUrl });
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(30000);
    const page = await context.newPage();
    const startedAt = Date.now();
    const record = { label, email: email || null, reusedLogin, landedOn, steps: [], shots: signupShots.filter((item) => item.label === label), video: null, videoMp4: null, narrated: null, narratedError: null, startedAt, filmedMs: 0, context, page };
    actors.push(record);

    // Steps come from the plan, in order. A step that is not the next plan row fails the film.
    // The next step starts only when the previous step's voice line is over.
    const step = async (title) => {
      const row = getNextPlanRow(plan, stepsDone, title);
      const clip = voiceClips[stepsDone] || null;
      stepsDone += 1;
      const number = stepsDone;
      await holdForVoiceLine();
      const stepStartedAt = Date.now();
      speakingStep = clip ? { startedAt: stepStartedAt, clipMs: clip.clipMs } : null;
      const spoken = getSpokenText(row);
      record.steps.push({ title, expected: row.expected, why: row.why, source: row.source, spoken, clipMs: clip ? clip.clipMs : null, voice: clip ? path.relative(outDir, path.resolve(clip.file)) : null, atMs: stepStartedAt - startedAt });
      await showCaption(page, { spoken: getCaptionText(row, number, plan.length), expected: `Expected: ${row.expected}` });
    };

    const shot = async (name, shotOptions = {}) => {
      const targets = [].concat(shotOptions.highlight || []);
      shotCount += 1;
      const file = path.join('shots', `${String(shotCount).padStart(2, '0')}-${getSlugOfText(label)}-${getSlugOfText(name)}.png`);
      await setCaptionVisible(page, false);
      const drawn = await drawHighlights(page, targets);
      await page.screenshot({ path: path.join(outDir, file), fullPage: Boolean(shotOptions.fullPage) });
      await clearHighlights(page);
      await setCaptionVisible(page, true);
      record.shots.push({ name, file, highlighted: drawn > 0, width: page.viewportSize().width });
    };

    // Same state, the three review widths, then back to the filming width.
    const shotAllWidths = async (name, shotOptions = {}) => {
      for (const reviewWidth of REVIEW_WIDTHS) {
        await page.setViewportSize({ width: reviewWidth, height: getHeightForWidth(reviewWidth) });
        await page.waitForTimeout(400);
        await shot(`${name}-${reviewWidth}`, shotOptions);
      }
      await page.setViewportSize(viewport);
    };

    // Many apps keep loading resources for a long time: wait for the DOM, not the load event.
    const open = async (targetPath) => {
      await page.goto(targetPath, { waitUntil: 'domcontentloaded' });
    };

    // A check that fails leaves a screenshot with the failing area in a red box. Soft: logged as a finding
    // and the film goes on (a wrong number). Hard (default): the film stops there (nothing left to click).
    const check = async (name, area, assertion, checkOptions = {}) => {
      try {
        await assertion();
      } catch (error) {
        const shotName = `fail-${name}`;
        await shot(shotName, { highlight: area ? [].concat(area) : [] }).catch(() => shot(shotName).catch(() => {}));
        const finding = { kind: checkOptions.kind || 'bug', name, step: record.steps.at(-1)?.title || null, atMs: Date.now() - startedAt, error: getFirstLineOfError(error), shot: record.shots.at(-1)?.file || null, actor: label };
        findings.push(finding);
        console.log(formatFinding(finding));
        if (!checkOptions.soft) throw error;
      }
    };

    return { page, step, shot, shotAllWidths, open, check, closeBanners: () => closeAppBanners(page, bannerButtons), label, landedOn };
  }

  try {
    const main = await createActor(flow.account || null, flow.label, { signup: flow.signup || null });
    if (flow.start) await main.open(flow.start);
    await flow.run({ ...main, actAs: createActor, baseUrl });
    const missed = getMissedPlanSteps(plan, stepsDone);
    if (missed.length) throw new Error(`The flow ended before these plan steps: ${missed.join(' | ')}`);
    await holdForVoiceLine();
  } catch (error) {
    failure = error;
    for (const actor of actors) {
      const file = path.join('shots', `failure-${getSlugOfText(actor.label)}.png`);
      await actor.page.screenshot({ path: path.join(outDir, file) }).then(() => actor.shots.push({ name: 'failure', file, highlighted: false })).catch(() => {});
    }
  }

  for (const actor of actors) {
    await actor.page.waitForTimeout(600).catch(() => {});
    const video = actor.page.video();
    actor.filmedMs = Date.now() - actor.startedAt;
    await actor.context.close();
    const rawPath = video ? await video.path().catch(() => null) : null;
    if (rawPath && existsSync(rawPath)) {
      const finalName = `${flowName}-${getSlugOfText(actor.label)}-${width}.webm`;
      renameSync(rawPath, path.join(outDir, finalName));
      actor.video = finalName;
      const mp4Path = await convertVideoToMp4(path.join(outDir, finalName));
      actor.videoMp4 = mp4Path ? path.basename(mp4Path) : null;
      // The mp4 is about 10 times smaller and plays everywhere: keep only that one.
      if (mp4Path) {
        rmSync(path.join(outDir, finalName));
        actor.video = actor.videoMp4;
      }
    }
  }
  await browser.close();
  rmSync(rawVideoDir, { recursive: true, force: true });

  const error = failure ? getFirstLineOfError(failure) : null;
  const filmPassed = !failure && findings.length === 0;
  const actorsToNarrate = rehearse ? [] : actors.filter((actor) => actor.videoMp4);
  // Every filmed actor must end with a narrated video: no mp4 means no narration, so the film is not done.
  if (!rehearse) actors.filter((actor) => !actor.videoMp4).forEach((actor) => { actor.narratedError = 'No mp4 video to narrate'; });
  if (actorsToNarrate.length) {
    // One closing line for every actor: how the film ended.
    const closing = { text: getClosingLine({ passed: filmPassed, plan, findings, error, stepsDone, lastStep: plan[stepsDone - 1]?.step || null }), file: path.join(voiceDir, 'closing.aiff'), clipMs: 0 };
    let closingError = null;
    try {
      await createVoiceClip(closing.text, closing.file, settings);
      closing.clipMs = await getMediaDurationMs(closing.file);
    } catch (voiceError) {
      closingError = `Closing voice line failed: ${getFirstLineOfError(voiceError)}`;
    }
    for (const actor of actorsToNarrate) {
      if (closingError) {
        actor.narratedError = closingError;
        continue;
      }
      const outName = actor.videoMp4.replace(/\.mp4$/, '-narrated.mp4');
      try {
        actor.narrated = await mergeActorNarration(actor, { outDir, outName, closing, gapMs: settings.gapMs });
        actor.video = outName;
        actor.narratedError = getNarratedCheckProblem(actor.narrated.check, actor.filmedMs + closing.clipMs);
        // The captions as a readable file, so the reviewer can point at a time or a step.
        const captionsFile = outName.replace(/\.mp4$/, '.captions.md');
        writeFileSync(path.join(outDir, captionsFile), buildCaptionTranscript({ flowName: flow.name, actorLabel: actor.label, width, videoFile: outName, baseUrl, filmedAt: getLocalClockText(new Date()), passed: filmPassed && !actor.narratedError, error: error || actor.narratedError, findings, cues: actor.narrated.cues }));
        actor.narrated.captions = captionsFile;
        delete actor.narrated.cues;
      } catch (mergeError) {
        actor.narratedError = getFirstLineOfError(mergeError);
      }
    }
  }

  const result = {
    flow: flow.name,
    baseUrl,
    width,
    rehearsal: rehearse,
    plan,
    // A film without its narration is not done.
    passed: filmPassed && !actors.some((actor) => actor.narratedError),
    error,
    findings,
    outDir,
    actors: actors.map(({ context, page, ...kept }) => kept),
  };
  writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  writeEvidenceFragment(outDir, result);
  return result;
}
