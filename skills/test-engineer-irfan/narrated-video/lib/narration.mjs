// Pure narration rules: plan rows, pacing, captions, closing line, ffmpeg arguments.
import fs from 'node:fs';
import path from 'node:path';

const requiredFields = ['step', 'expected', 'why', 'source'];
const closingTailMs = 600;

export function validateNarratedPlan(plan) {
  if (!Array.isArray(plan) || plan.length === 0) throw new Error('Plan must be a non-empty array of rows');
  plan.forEach((row, index) => {
    const rowNumber = index + 1;
    for (const field of requiredFields) {
      if (typeof row?.[field] !== 'string' || row[field].trim() === '') throw new Error(`Plan row ${rowNumber} needs "${field}"`);
    }
    if (!row.source.startsWith('.learning/') && !row.source.startsWith('ticket:')) {
      throw new Error(`Plan row ${rowNumber} "source" must start with ".learning/" or "ticket:"`);
    }
  });
  return plan;
}

export function checkLearningSources(plan, repoDir, exists = fs.existsSync) {
  plan.forEach((row, index) => {
    if (!row.source.startsWith('.learning/')) return;
    const file = path.normalize(row.source.split('#')[0]);
    if (!file.startsWith('.learning/')) throw new Error(`Plan row ${index + 1} source must stay inside .learning/`);
    if (!exists(path.join(repoDir, file))) throw new Error(`Plan row ${index + 1} source not found: ${file}`);
  });
}

export function getSpokenText(row) {
  const step = row.step.trim().replace(/[.!?,;:]+$/, '');
  const why = row.why.trim();
  return `${step}. ${/[.!?]$/.test(why) ? why : `${why}.`}`;
}

export function getCaptionText(row, index, total) {
  return `${index}/${total}  ${getSpokenText(row)}`;
}

export function getHoldMs({ stepStartMs, clipMs, gapMs, nowMs }) {
  return Math.max(0, stepStartMs + clipMs + gapMs - nowMs);
}

export function getCuesForActor(steps, videoEndMs) {
  return steps.map((step, index) => ({
    startMs: step.atMs,
    endMs: index + 1 < steps.length ? steps[index + 1].atMs : videoEndMs,
    text: step.spoken,
  }));
}

function formatSrtTime(ms) {
  const pad = (value, size = 2) => String(value).padStart(size, '0');
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(ms % 1000, 3)}`;
}

export function buildSrt(cues) {
  return cues
    .map((cue, index) => `${index + 1}\n${formatSrtTime(cue.startMs)} --> ${formatSrtTime(cue.endMs)}\n${cue.text}\n`)
    .join('\n');
}

export function getClosingLine({ passed, plan, findings, stepsDone, lastStep }) {
  if (findings.length > 0) {
    const count = findings.length === 1 ? '1 finding' : `${findings.length} findings`;
    return `The film finished with ${count}. The report has the details.`;
  }
  if (!passed && !stepsDone) return 'The film failed before the first step. The report has the details.';
  if (!passed) return `The film failed at step ${stepsDone}, ${lastStep}. The report has the details.`;
  return `All ${plan.length} planned steps ran, and every check passed.`;
}

export function buildMergeArguments({ video, clips, closing, srt, videoMs, out }) {
  const voices = closing ? [...clips, closing] : clips;
  const padMs = closing ? Math.max(0, closing.atMs + closing.clipMs + closingTailMs - videoMs) : 0;
  const padSeconds = Number((padMs / 1000).toFixed(3));
  const voiceFilters = voices.map((voice, index) => `[${index + 1}:a]adelay=${voice.atMs}|${voice.atMs}[a${index}]`);
  const voiceLabels = voices.map((_, index) => `[a${index}]`).join('');
  const filter = [
    `[0:v]tpad=stop_mode=clone:stop_duration=${padSeconds}[v]`,
    ...voiceFilters,
    `${voiceLabels}amix=inputs=${voices.length}:normalize=0[aout]`,
  ].join(';');
  return [
    '-y', '-loglevel', 'error',
    '-i', video,
    ...voices.flatMap((voice) => ['-i', voice.file]),
    '-i', srt,
    '-filter_complex', filter,
    '-map', '[v]', '-map', '[aout]', '-map', `${voices.length + 1}:s`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '28',
    '-c:a', 'aac', '-c:s', 'mov_text', '-movflags', '+faststart',
    out,
  ];
}
