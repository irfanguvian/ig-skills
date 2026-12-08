// The caption transcript: a readable file next to the video, so a reviewer can point at a time or a step.
import { describe, expect, it } from 'vitest';
import { buildCaptionTranscript } from '../lib/narration.mjs';

const film = {
  flowName: 'guest login page',
  actorLabel: 'guest',
  width: 1440,
  videoFile: 'guest-login-page-guest-1440-narrated.mp4',
  baseUrl: 'http://localhost:3000',
  filmedAt: '2026-12-08 11:00',
  passed: true,
  error: null,
  findings: [],
  cues: [
    { startMs: 325, endMs: 9491, text: 'Login page is open. Sign in is by email code.', step: { title: 'Login page is open', expected: 'Send code is off', source: '.learning/modules/accounts.md' } },
    { startMs: 9491, endMs: 18472, text: 'Type an email. A code needs an email | first.', step: { title: 'Type an email', expected: 'Send code turns on', source: 'ticket: T-1 row 2' } },
    { startMs: 18472, endMs: 22082, text: 'All 2 planned steps ran, and every check passed.', step: null },
  ],
};

describe('buildCaptionTranscript', () => {
  const text = buildCaptionTranscript(film);

  it('starts with the flow, the video, the result and where it ran', () => {
    expect(text.split('\n')[0]).toBe('# Captions: guest login page (guest, 1440 px)');
    expect(text).toContain('Video: guest-login-page-guest-1440-narrated.mp4 · Result: PASS · App: http://localhost:3000 · Filmed: 2026-12-08 11:00');
  });

  it('has one row per step with its time, words, expected and source, then the closing line', () => {
    expect(text).toContain('| 1 | 00:00.3–00:09.5 | Login page is open | Login page is open. Sign in is by email code. | Send code is off | .learning/modules/accounts.md |');
    expect(text).toContain('| 2 | 00:09.5–00:18.5 | Type an email | Type an email. A code needs an email \\| first. | Send code turns on | ticket: T-1 row 2 |');
    expect(text).toContain('| end | 00:18.5–00:22.1 | Closing line | All 2 planned steps ran, and every check passed. | | film result |');
  });

  it('a failed film shows FAIL and its error and findings', () => {
    const failed = buildCaptionTranscript({ ...film, passed: false, error: 'Saved never showed', findings: [{ name: 'total', error: 'wrong sum' }] });
    expect(failed).toContain('Result: FAIL');
    expect(failed).toContain('Error: Saved never showed');
    expect(failed).toContain('Finding: total (wrong sum)');
  });
});
