// Project settings: kept outside the repo, local and staging hosts only.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertBaseUrlAllowed, loadProjectSettings, validateProjectSettings } from '../lib/settings.mjs';

const good = { voice: 'Samantha', rate: 175, gapMs: 600, allowedHosts: ['localhost', '127.0.0.1', 'staging.example.test'], repoDir: '/repo' };

describe('validateProjectSettings', () => {
  it('accepts local and staging hosts', () => {
    expect(validateProjectSettings(good)).toEqual(good);
  });

  it('refuses a host that is not local or staging', () => {
    expect(() => validateProjectSettings({ ...good, allowedHosts: ['localhost', 'app.example.test'] })).toThrow('allowedHosts: app.example.test is not local or staging');
  });

  it('refuses settings without a voice or a repoDir', () => {
    expect(() => validateProjectSettings({ ...good, voice: '' })).toThrow('settings need "voice"');
    expect(() => validateProjectSettings({ ...good, repoDir: undefined })).toThrow('settings need "repoDir"');
  });
});

describe('assertBaseUrlAllowed', () => {
  it('lets a listed host through and refuses one that is not listed', () => {
    expect(() => assertBaseUrlAllowed(good, 'http://localhost:3000')).not.toThrow();
    expect(() => assertBaseUrlAllowed(good, 'https://other.example.test')).toThrow('Refusing to film other.example.test: not in allowedHosts');
  });
});

describe('loadProjectSettings', () => {
  it('reads <dir>/<name>.json and validates it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'nv-settings-'));
    writeFileSync(path.join(dir, 'demo.json'), JSON.stringify(good));
    expect(loadProjectSettings('demo', dir)).toEqual(good);
  });

  it('refuses a project name with path parts', () => {
    expect(() => loadProjectSettings('../demo', '/tmp')).toThrow('project name must be letters, digits and dashes');
  });

  it('says which file is missing', () => {
    expect(() => loadProjectSettings('nope', '/nonexistent-dir')).toThrow('No narration settings: /nonexistent-dir/nope.json');
  });
});
