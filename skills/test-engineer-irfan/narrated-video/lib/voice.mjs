// Voice lines: macOS say writes one clip per plan step; ffprobe measures it. No shell: text is free text.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { getSpokenText } from './narration.mjs';

const runFile = promisify(execFile);

export async function createVoiceClip(text, file, { voice, rate }) {
  await runFile('say', ['-v', voice, '-r', String(rate), '-o', file, '--', text]);
}

export async function getMediaDurationMs(file) {
  const { stdout } = await runFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]);
  const seconds = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(seconds)) throw new Error(`No duration for ${file}`);
  return Math.round(seconds * 1000);
}

export async function createVoiceClips(rows, dir, settings) {
  const clips = [];
  for (const [index, row] of rows.entries()) {
    const file = path.join(dir, `clip-${String(index + 1).padStart(2, '0')}.aiff`);
    await createVoiceClip(getSpokenText(row), file, settings);
    clips.push({ file, clipMs: await getMediaDurationMs(file) });
  }
  return clips;
}
