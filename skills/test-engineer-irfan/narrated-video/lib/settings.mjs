// Project settings: kept outside the repo, local and staging hosts only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const defaultSettingsDir = path.join(os.homedir(), '.claude/narrated-video/projects');

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isNumberBetween(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isLocalOrStagingHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || (isNonEmptyString(host) && host.startsWith('staging.'));
}

export function validateProjectSettings(settings) {
  for (const field of ['voice', 'repoDir']) {
    if (!isNonEmptyString(settings?.[field])) throw new Error(`settings need "${field}"`);
  }
  if (!isNumberBetween(settings.rate, 100, 300)) throw new Error('settings need "rate" as a number from 100 to 300');
  if (!isNumberBetween(settings.gapMs, 0, 3000)) throw new Error('settings need "gapMs" as a number from 0 to 3000');
  if (!Array.isArray(settings.allowedHosts) || settings.allowedHosts.length === 0) throw new Error('settings need "allowedHosts"');
  for (const host of settings.allowedHosts) {
    if (!isLocalOrStagingHost(host)) throw new Error(`allowedHosts: ${host} is not local or staging`);
  }
  return settings;
}

export function assertBaseUrlAllowed(settings, baseUrl) {
  const { hostname } = new URL(baseUrl);
  if (!settings.allowedHosts.includes(hostname)) throw new Error(`Refusing to film ${hostname}: not in allowedHosts`);
}

export function loadProjectSettings(name, dir = defaultSettingsDir) {
  if (typeof name !== 'string' || !/^[a-z0-9-]+$/i.test(name)) throw new Error('project name must be letters, digits and dashes');
  const file = path.join(dir, `${name}.json`);
  if (!fs.existsSync(file)) throw new Error(`No narration settings: ${file}`);
  return validateProjectSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
}
