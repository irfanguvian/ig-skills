// Merge: the film, the voice clips and the captions become one mp4; the .srt stays next to it.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { buildMergeArguments, buildSrt } from './narration.mjs';

const runFile = promisify(execFile);

export async function mergeNarratedVideo({ video, videoMs, clips, closing, cues, out }) {
  const srt = `${out.replace(/\.mp4$/i, '')}.srt`;
  await fs.writeFile(srt, buildSrt(cues));
  await runFile('ffmpeg', buildMergeArguments({ video, clips, closing, srt, videoMs, out }));
}

export async function checkNarratedVideo(file) {
  const { stdout } = await runFile('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  const { streams = [], format = {} } = JSON.parse(stdout);
  const hasStream = (type) => streams.some((stream) => stream.codec_type === type);
  return {
    hasVideo: hasStream('video'),
    hasAudio: hasStream('audio'),
    hasSubtitles: hasStream('subtitle'),
    durationMs: Math.round(Number.parseFloat(format.duration) * 1000),
  };
}
