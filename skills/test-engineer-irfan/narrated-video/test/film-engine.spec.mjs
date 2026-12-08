// Integration of the film engine with a fake browser: the checks run before a browser opens,
// voice comes first, and each step stays on screen until its voice line is over.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { filmFlow } from '../lib/film-engine.mjs';

const browserLog = vi.hoisted(() => ({ launches: 0, launchesBeforeVoice: null }));

// macOS say and ffmpeg are the outside boundary: a clip is 300 ms long, no merge runs (no video file).
vi.mock('../lib/voice.mjs', () => ({
  createVoiceClips: async (rows, dir) => {
    browserLog.launchesBeforeVoice = browserLog.launches;
    return rows.map((_, index) => ({ file: path.join(dir, `clip-${index + 1}.aiff`), clipMs: 300 }));
  },
  createVoiceClip: async () => {},
  getMediaDurationMs: async () => 300,
}));
vi.mock('../lib/merge.mjs', () => ({ mergeNarratedVideo: async () => {}, checkNarratedVideo: async () => ({}) }));

function createFakeChromium() {
  const page = { evaluate: async () => {}, waitForTimeout: async () => {}, video: () => null, screenshot: async () => {}, goto: async () => {} };
  const context = { setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, newPage: async () => page, close: async () => {} };
  return {
    launch: async () => {
      browserLog.launches += 1;
      return { newContext: async () => context, close: async () => {} };
    },
  };
}

function createProject(allowedHosts = ['localhost']) {
  return {
    chromium: createFakeChromium(),
    getLoginStateFile: async () => { throw new Error('no login in this test'); },
    bannerButtons: ['OK'],
    defaultBaseUrl: 'http://localhost:3000',
    baseUrlEnvName: 'FILM_ENGINE_TEST_BASE_URL',
    settings: { voice: 'Samantha', rate: 175, gapMs: 100, allowedHosts, repoDir: mkdtempSync(path.join(tmpdir(), 'film-engine-repo-')) },
  };
}

const plan = [
  { step: 'Open the page', expected: 'The page shows', why: 'A user starts here', source: 'ticket:T-1 row 1' },
  { step: 'Press save', expected: 'Saved shows', why: 'Saving keeps the work', source: 'ticket:T-1 row 2' },
];

function createFlow(planRows = plan) {
  return {
    name: 'film engine test',
    plan: planRows,
    async run({ step }) {
      await step('Open the page');
      await step('Press save');
    },
  };
}

const getOutDir = () => mkdtempSync(path.join(tmpdir(), 'film-engine-out-'));

describe('filmFlow narration', () => {
  beforeEach(() => {
    browserLog.launches = 0;
    browserLog.launchesBeforeVoice = null;
  });

  it('refuses a plan row without a why before a browser opens', async () => {
    const rows = [{ step: 'Open the page', expected: 'The page shows', source: 'ticket:T-1' }];
    await expect(filmFlow(createFlow(rows), { outDir: getOutDir() }, createProject())).rejects.toThrow('Plan row 1 needs "why"');
    expect(browserLog.launches).toBe(0);
  });

  it('refuses a base URL outside allowedHosts before a browser opens', async () => {
    await expect(filmFlow(createFlow(), { outDir: getOutDir(), baseUrl: 'https://example.com' }, createProject())).rejects.toThrow('Refusing to film example.com');
    expect(browserLog.launches).toBe(0);
  });

  it('makes the voice first and holds each step until its voice line and the gap are over', async () => {
    const result = await filmFlow(createFlow(), { outDir: getOutDir() }, createProject());
    // The fake browser records no video: the steps pass, but a film with nothing to narrate is not done.
    expect(result.error).toBe(null);
    expect(result.actors[0].narratedError).toBe('No mp4 video to narrate');
    expect(result.passed).toBe(false);
    expect(browserLog.launchesBeforeVoice).toBe(0);
    const [first, second] = result.actors[0].steps;
    expect(second.atMs - first.atMs).toBeGreaterThanOrEqual(300 + 100);
    expect(first).toMatchObject({ title: 'Open the page', why: 'A user starts here', source: 'ticket:T-1 row 1', clipMs: 300, spoken: 'Open the page. A user starts here.' });
  });

  it('rehearses at full speed: no voice, no hold', async () => {
    const result = await filmFlow(createFlow(), { outDir: getOutDir(), rehearse: true }, createProject());
    expect(result.passed).toBe(true);
    expect(browserLog.launchesBeforeVoice).toBe(null);
    const [first, second] = result.actors[0].steps;
    expect(second.atMs - first.atMs).toBeLessThan(300);
    expect(first.clipMs).toBe(null);
  });
});
