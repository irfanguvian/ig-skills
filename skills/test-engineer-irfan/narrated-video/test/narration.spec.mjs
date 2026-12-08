// Pure narration rules: plan rows, pacing, captions, closing line, ffmpeg arguments.
import { describe, expect, it } from 'vitest';
import {
  buildMergeArguments,
  buildSrt,
  checkLearningSources,
  getCaptionText,
  getClosingLine,
  getCuesForActor,
  getHoldMs,
  getSpokenText,
  validateNarratedPlan,
} from '../lib/narration.mjs';

const goodRow = { step: 'Open the invoices page', expected: 'The Invoices heading shows', why: 'Tutors bill parents from this page', source: '.learning/modules/invoices.md#Rules' };

describe('validateNarratedPlan', () => {
  it('accepts rows with step, expected, why and a .learning or ticket source', () => {
    const plan = [goodRow, { ...goodRow, step: 'Send it', source: 'ticket: T-12 expectation row 2' }];
    expect(validateNarratedPlan(plan)).toBe(plan);
  });

  it('refuses a row without a why line, naming the row', () => {
    expect(() => validateNarratedPlan([goodRow, { ...goodRow, why: '' }])).toThrow('Plan row 2 needs "why"');
  });

  it('refuses a row without a source', () => {
    expect(() => validateNarratedPlan([{ ...goodRow, source: undefined }])).toThrow('Plan row 1 needs "source"');
  });

  it('refuses a source that is neither .learning/ nor ticket:', () => {
    expect(() => validateNarratedPlan([{ ...goodRow, source: 'my guess' }])).toThrow('Plan row 1 "source" must start with ".learning/" or "ticket:"');
  });
});

describe('checkLearningSources', () => {
  it('passes when every .learning source file exists; ticket sources are not looked up', () => {
    const seen = [];
    const exists = (file) => { seen.push(file); return true; };
    checkLearningSources([goodRow, { ...goodRow, source: 'ticket: T-12' }], '/repo', exists);
    expect(seen).toEqual(['/repo/.learning/modules/invoices.md']);
  });

  it('refuses a .learning source file that does not exist, naming the row and file', () => {
    expect(() => checkLearningSources([goodRow], '/repo', () => false)).toThrow('Plan row 1 source not found: .learning/modules/invoices.md');
  });

  it('refuses a source that climbs out of .learning', () => {
    expect(() => checkLearningSources([{ ...goodRow, source: '.learning/../secrets.md' }], '/repo', () => true)).toThrow('Plan row 1 source must stay inside .learning/');
  });
});

describe('spoken text and caption', () => {
  it('speaks the step then the why, as one sentence pair', () => {
    expect(getSpokenText({ ...goodRow, step: 'Open the invoices page.' })).toBe('Open the invoices page. Tutors bill parents from this page.');
  });

  it('caption line is the spoken text with the step count in front', () => {
    expect(getCaptionText(goodRow, 3, 7)).toBe('3/7  Open the invoices page. Tutors bill parents from this page.');
  });
});

describe('getHoldMs', () => {
  it('waits until the voice line and the gap are over', () => {
    expect(getHoldMs({ stepStartMs: 1000, clipMs: 3000, gapMs: 600, nowMs: 2000 })).toBe(2600);
  });

  it('does not wait when the actions already took longer than the voice', () => {
    expect(getHoldMs({ stepStartMs: 1000, clipMs: 3000, gapMs: 600, nowMs: 5000 })).toBe(0);
  });
});

describe('captions', () => {
  it('each cue ends where the next step starts; the last ends at the video end', () => {
    const steps = [{ atMs: 500, spoken: 'One.' }, { atMs: 4200, spoken: 'Two.' }];
    expect(getCuesForActor(steps, 9000)).toEqual([
      { startMs: 500, endMs: 4200, text: 'One.' },
      { startMs: 4200, endMs: 9000, text: 'Two.' },
    ]);
  });

  it('writes standard SRT with HH:MM:SS,mmm times', () => {
    const srt = buildSrt([
      { startMs: 500, endMs: 4200, text: 'One.' },
      { startMs: 61000, endMs: 3723004, text: 'Two.' },
    ]);
    expect(srt).toBe('1\n00:00:00,500 --> 00:00:04,200\nOne.\n\n2\n00:01:01,000 --> 01:02:03,004\nTwo.\n');
  });
});

describe('getClosingLine', () => {
  it('a passed film says every planned step ran and passed', () => {
    expect(getClosingLine({ passed: true, plan: new Array(7).fill(goodRow), findings: [], error: null, stepsDone: 7 })).toBe('All 7 planned steps ran, and every check passed.');
  });

  it('a failed film names the step it stopped at and never says passed', () => {
    const line = getClosingLine({ passed: false, plan: [goodRow, { ...goodRow, step: 'Send it' }], findings: [], error: 'timeout', stepsDone: 2, lastStep: 'Send it' });
    expect(line).toBe('The film failed at step 2, Send it. The report has the details.');
    expect(line).not.toMatch(/passed/);
  });

  it('a film with findings says how many', () => {
    expect(getClosingLine({ passed: false, plan: [goodRow], findings: [{}, {}], error: null, stepsDone: 1 })).toBe('The film finished with 2 findings. The report has the details.');
  });
});

describe('buildMergeArguments', () => {
  const args = buildMergeArguments({
    video: 'film.mp4',
    clips: [{ file: 'clip-1.aiff', atMs: 500 }, { file: 'clip-2.aiff', atMs: 3500 }],
    closing: { file: 'closing.aiff', atMs: 8000, clipMs: 2500 },
    srt: 'captions.srt',
    videoMs: 8000,
    out: 'film-narrated.mp4',
  });
  const text = args.join(' ');

  it('places each voice clip at its step start', () => {
    expect(text).toContain('adelay=500|500');
    expect(text).toContain('adelay=3500|3500');
    expect(text).toContain('adelay=8000|8000');
  });

  it('holds the last frame long enough for the closing line', () => {
    expect(text).toMatch(/tpad=stop_mode=clone:stop_duration=3\.1/);
  });

  it('inputs are the video, the clips, the closing line, then the captions', () => {
    const inputs = args.flatMap((value, index) => (value === '-i' ? [args[index + 1]] : []));
    expect(inputs).toEqual(['film.mp4', 'clip-1.aiff', 'clip-2.aiff', 'closing.aiff', 'captions.srt']);
  });

  it('writes video, mixed voice and a soft subtitle track to the output', () => {
    expect(text).toContain('amix=inputs=3');
    expect(text).toContain('-c:s mov_text');
    expect(args.at(-1)).toBe('film-narrated.mp4');
  });
});
