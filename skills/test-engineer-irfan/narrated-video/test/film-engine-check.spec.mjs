// Review fix: the merged file is checked; a missing track or an unknown length fails the film.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { filmFlow } from '../lib/film-engine.mjs';

const mergeCheck = vi.hoisted(() => ({ value: null }));
vi.mock('../lib/voice.mjs', () => ({
  createVoiceClips: async (rows, dir) => rows.map((_, index) => ({ file: path.join(dir, `clip-${index + 1}.aiff`), clipMs: 300 })),
  createVoiceClip: async () => {},
  getMediaDurationMs: async () => 300,
}));
vi.mock('../lib/merge.mjs', () => ({ mergeNarratedVideo: async () => {}, checkNarratedVideo: async () => mergeCheck.value }));

function createProject() {
  const rawVideo = path.join(mkdtempSync(path.join(tmpdir(), 'film-check-raw-')), 'raw.webm');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=2', '-pix_fmt', 'yuv420p', '-f', 'mp4', rawVideo]);
  const page = { evaluate: async () => {}, waitForTimeout: async () => {}, video: () => ({ path: async () => rawVideo }), screenshot: async () => {}, goto: async () => {} };
  const context = { setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, newPage: async () => page, close: async () => {} };
  return {
    chromium: { launch: async () => ({ newContext: async () => context, close: async () => {} }) },
    getLoginStateFile: async () => { throw new Error('no login in this test'); },
    bannerButtons: [],
    defaultBaseUrl: 'http://localhost:3000',
    baseUrlEnvName: 'FILM_ENGINE_TEST_BASE_URL',
    settings: { voice: 'Samantha', rate: 175, gapMs: 100, allowedHosts: ['localhost'], repoDir: mkdtempSync(path.join(tmpdir(), 'film-check-repo-')) },
  };
}

const flow = {
  name: 'check test',
  plan: [{ step: 'Open the page', expected: 'The page shows', why: 'A user starts here', source: 'ticket:T-1 row 1' }],
  async run({ step }) { await step('Open the page'); },
};
const film = () => filmFlow(flow, { outDir: mkdtempSync(path.join(tmpdir(), 'film-check-out-')) }, createProject());

describe('narrated video check', () => {
  beforeEach(() => { mergeCheck.value = null; });

  it('passes when video, audio and subtitles are there and it is long enough', async () => {
    mergeCheck.value = { hasVideo: true, hasAudio: true, hasSubtitles: true, durationMs: 99999 };
    const result = await film();
    expect(result.actors[0].narratedError).toBe(null);
    expect(result.passed).toBe(true);
  }, 30000);

  it('fails the film when the subtitle track is missing', async () => {
    mergeCheck.value = { hasVideo: true, hasAudio: true, hasSubtitles: false, durationMs: 99999 };
    const result = await film();
    expect(result.actors[0].narratedError).toBe('Narrated video has no subtitle track');
    expect(result.passed).toBe(false);
  }, 30000);

  it('fails the film when the length is unknown', async () => {
    mergeCheck.value = { hasVideo: true, hasAudio: true, hasSubtitles: true, durationMs: Number.NaN };
    const result = await film();
    expect(result.actors[0].narratedError).toBe('Narrated video length is unknown');
    expect(result.passed).toBe(false);
  }, 30000);
});
