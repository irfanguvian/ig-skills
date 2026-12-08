// Review fixes, real say + ffmpeg with a fake browser: a failed film never sounds like a pass,
// and its closing line starts only after the last step's voice line is over.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { filmFlow } from '../lib/film-engine.mjs';

function createFakeChromium() {
  const rawVideo = path.join(mkdtempSync(path.join(tmpdir(), 'film-review-raw-')), 'raw.webm');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=8', '-pix_fmt', 'yuv420p', '-f', 'mp4', rawVideo]);
  const page = { evaluate: async () => {}, waitForTimeout: async () => {}, video: () => ({ path: async () => rawVideo }), screenshot: async () => {}, goto: async () => {} };
  const context = { setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, newPage: async () => page, close: async () => {} };
  return { launch: async () => ({ newContext: async () => context, close: async () => {} }) };
}

const project = () => ({
  chromium: createFakeChromium(),
  getLoginStateFile: async () => { throw new Error('no login in this test'); },
  bannerButtons: [],
  defaultBaseUrl: 'http://localhost:3000',
  baseUrlEnvName: 'FILM_ENGINE_TEST_BASE_URL',
  settings: { voice: 'Samantha', rate: 260, gapMs: 100, allowedHosts: ['localhost'], repoDir: mkdtempSync(path.join(tmpdir(), 'film-review-repo-')) },
});

const plan = [
  { step: 'Open the page', expected: 'The page shows', why: 'A user starts here', source: 'ticket:T-1 row 1' },
  { step: 'Press save', expected: 'Saved shows', why: 'Saving keeps the work', source: 'ticket:T-1 row 2' },
];

const getCues = (srt) => srt.trim().split('\n\n').map((block) => {
  const [, times, ...text] = block.split('\n');
  const toMs = (value) => { const [h, m, rest] = value.split(':'); const [s, ms] = rest.split(','); return ((+h * 60 + +m) * 60 + +s) * 1000 + +ms; };
  const [start, end] = times.split(' --> ').map(toMs);
  return { startMs: start, endMs: end, text: text.join('\n') };
});

describe('a failed film', () => {
  it('says where it failed, never "passed", after the last voice line is over', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'film-review-out-'));
    const flow = { name: 'review test', plan, async run({ step }) { await step('Open the page'); throw new Error('Saved never showed'); } };
    const result = await filmFlow(flow, { outDir }, project());
    const [actor] = result.actors;
    expect(result.passed).toBe(false);
    const cues = getCues(readFileSync(path.join(outDir, actor.narrated.srt), 'utf8'));
    const closing = cues.at(-1);
    expect(closing.text).toBe('The film failed at step 1, Open the page. The report has the details.');
    expect(cues.map((cue) => cue.text).join(' ')).not.toMatch(/passed/);
    const [first] = actor.steps;
    expect(closing.startMs).toBeGreaterThanOrEqual(first.atMs + first.clipMs + 100);
    const captions = readFileSync(path.join(outDir, actor.narrated.captions), 'utf8');
    expect(actor.narrated.captions).toBe('review-test-guest-1440-narrated.captions.md');
    expect(captions).toContain('Result: FAIL');
    expect(captions).toContain('Error: Saved never showed');
    expect(captions).toContain('| 1 | ');
    expect(captions).toContain('| Open the page | Open the page. A user starts here. | The page shows | ticket:T-1 row 1 |');
    expect(captions).toContain('| end | ');
  }, 60000);

  it('that fails before the first step says so, not "step 0"', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'film-review-out-'));
    const flow = { name: 'review test', plan, async run() { throw new Error('page never loaded'); } };
    const result = await filmFlow(flow, { outDir }, project());
    const cues = getCues(readFileSync(path.join(outDir, result.actors[0].narrated.srt), 'utf8'));
    expect(cues.at(-1).text).toBe('The film failed before the first step. The report has the details.');
  }, 60000);
});

describe('a passed film', () => {
  it('keeps filming until the last voice line and the gap are over', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'film-review-out-'));
    const flow = { name: 'review test', plan, async run({ step }) { await step('Open the page'); await step('Press save'); } };
    const result = await filmFlow(flow, { outDir }, project());
    const [actor] = result.actors;
    expect(result.passed).toBe(true);
    const last = actor.steps.at(-1);
    expect(actor.filmedMs).toBeGreaterThanOrEqual(last.atMs + last.clipMs + 100);
  }, 60000);
});
