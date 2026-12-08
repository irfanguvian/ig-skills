// Integration: real macOS say + ffmpeg. Two voice lines over a short test video come out as one mp4
// with a video, an audio and a subtitle track, long enough for the closing line.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkNarratedVideo, mergeNarratedVideo } from '../lib/merge.mjs';
import { createVoiceClip, getMediaDurationMs } from '../lib/voice.mjs';

describe('voice + merge', () => {
  it('makes one narrated mp4 with audio and subtitles', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nv-merge-'));
    const video = path.join(dir, 'film.mp4');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=4', '-pix_fmt', 'yuv420p', video]);
    const settings = { voice: 'Samantha', rate: 200 };
    const first = path.join(dir, 'clip-1.aiff');
    const closing = path.join(dir, 'closing.aiff');
    await createVoiceClip('Open the page. It starts the flow.', first, settings);
    await createVoiceClip('All 1 planned steps ran, and every check passed.', closing, settings);
    const firstMs = await getMediaDurationMs(first);
    const closingMs = await getMediaDurationMs(closing);
    expect(firstMs).toBeGreaterThan(500);

    const out = path.join(dir, 'film-narrated.mp4');
    await mergeNarratedVideo({
      video,
      videoMs: 4000,
      clips: [{ file: first, atMs: 200 }],
      closing: { file: closing, atMs: 4000, clipMs: closingMs },
      cues: [{ startMs: 200, endMs: 4000, text: 'Open the page. It starts the flow.' }],
      out,
    });

    const check = await checkNarratedVideo(out);
    expect(check.hasVideo).toBe(true);
    expect(check.hasAudio).toBe(true);
    expect(check.hasSubtitles).toBe(true);
    expect(check.durationMs).toBeGreaterThanOrEqual(4000 + closingMs);
  }, 60000);
});
