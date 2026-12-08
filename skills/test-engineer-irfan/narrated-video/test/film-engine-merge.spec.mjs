// Integration: fake browser, real macOS say + ffmpeg. The filmed mp4 becomes `<name>-narrated.mp4`;
// a merge that fails makes the film fail (a film without its narration is not done).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { filmFlow } from '../lib/film-engine.mjs';

function createFakeChromium() {
  const rawVideo = path.join(mkdtempSync(path.join(tmpdir(), 'film-engine-raw-')), 'raw.webm');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=8', '-pix_fmt', 'yuv420p', '-f', 'mp4', rawVideo]);
  const page = { evaluate: async () => {}, waitForTimeout: async () => {}, video: () => ({ path: async () => rawVideo }), screenshot: async () => {}, goto: async () => {} };
  const context = { setDefaultTimeout() {}, setDefaultNavigationTimeout() {}, newPage: async () => page, close: async () => {} };
  return { launch: async () => ({ newContext: async () => context, close: async () => {} }) };
}

function createProject() {
  return {
    chromium: createFakeChromium(),
    getLoginStateFile: async () => { throw new Error('no login in this test'); },
    bannerButtons: [],
    defaultBaseUrl: 'http://localhost:3000',
    baseUrlEnvName: 'FILM_ENGINE_TEST_BASE_URL',
    settings: { voice: 'Samantha', rate: 260, gapMs: 100, allowedHosts: ['localhost'], repoDir: mkdtempSync(path.join(tmpdir(), 'film-engine-repo-')) },
  };
}

function createFlow(afterSteps = () => {}) {
  return {
    name: 'merge test',
    plan: [{ step: 'Open the page', expected: 'The page shows', why: 'A user starts here', source: 'ticket:T-1 row 1' }],
    async run({ step }) {
      await step('Open the page');
      afterSteps();
    },
  };
}

describe('filmFlow narrated mp4', () => {
  it('merges voice and subtitles into <flow>-<actor>-<width>-narrated.mp4 and points the result to it', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'film-engine-out-'));
    const result = await filmFlow(createFlow(), { outDir }, createProject());
    const [actor] = result.actors;
    expect(result.passed).toBe(true);
    expect(actor.narrated.file).toBe('merge-test-guest-1440-narrated.mp4');
    expect(actor.narrated.srt).toBe('merge-test-guest-1440-narrated.srt');
    expect(actor.narrated.check).toMatchObject({ hasVideo: true, hasAudio: true, hasSubtitles: true });
    const saved = JSON.parse(readFileSync(path.join(outDir, 'result.json'), 'utf8'));
    expect(saved.actors[0].video).toBe('merge-test-guest-1440-narrated.mp4');
    expect(readFileSync(path.join(outDir, 'evidence.html'), 'utf8')).toContain('src="merge-test-guest-1440-narrated.mp4"');
  }, 60000);

  it('fails the film when the merge fails', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'film-engine-out-'));
    // The step voice clip disappears before the merge, so ffmpeg cannot read it.
    const result = await filmFlow(createFlow(() => rmSync(path.join(outDir, 'voice', 'clip-01.aiff'))), { outDir }, createProject());
    const [actor] = result.actors;
    expect(result.passed).toBe(false);
    expect(actor.narrated).toBe(null);
    expect(actor.narratedError).toContain('Command failed: ffmpeg');
    expect(actor.video).toBe('merge-test-guest-1440.mp4');
  }, 60000);
});
