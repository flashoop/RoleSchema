import {
  DEFAULT_SETTINGS,
  MAX_DESCRIPTION_CHARS,
  MAX_PRESET_BYTES,
  MAX_ROLE_CHARS,
  MAX_SYNC_TTL_SECONDS,
  MAX_TITLE_CHARS,
  MIN_SYNC_TTL_SECONDS,
  RAW_GITHUB_ORIGIN,
  VALID_MODES,
  VALID_PLATFORMS,
} from './constants.js';

const PRESET_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TAG = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REF = /^[A-Za-z0-9._/-]{1,128}$/;
const REL_PATH = /^[A-Za-z0-9._/-]{1,256}$/;
const SHA256 = /^[a-f0-9]{64}$/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Rejects empty, "." and ".." segments, and any "..": URL parsers would normalize them away. */
const hasSafeSegments = (path) =>
  !path.includes('..') && path.split('/').every((segment) => segment !== '' && segment !== '.');

export const isValidPresetId = (id) => typeof id === 'string' && PRESET_ID.test(id);

export const isValidRepo = (repo) =>
  typeof repo === 'string' && REPO.test(repo) && hasSafeSegments(repo);

export const isValidRef = (ref) =>
  typeof ref === 'string' && REF.test(ref) && hasSafeSegments(ref);

export const utf8ByteLength = (text) => new TextEncoder().encode(text).byteLength;

/** Builds a raw.githubusercontent.com URL. Throws on anything that could leave that repo path. */
export function buildRawUrl(repo, ref, relPath) {
  if (!isValidRepo(repo)) throw new Error('Invalid GitHub repository; expected "owner/repo"');
  if (!isValidRef(ref)) throw new Error('Invalid Git ref');
  if (typeof relPath !== 'string' || !REL_PATH.test(relPath) || !hasSafeSegments(relPath)) {
    throw new Error('Invalid repository file path');
  }
  const url = `${RAW_GITHUB_ORIGIN}/${repo}/${ref}/${relPath}`;
  const parsed = new URL(url);
  if (parsed.origin !== RAW_GITHUB_ORIGIN || parsed.href !== url) {
    throw new Error('Refusing to build a URL outside raw.githubusercontent.com');
  }
  return url;
}

function checkText(errors, label, value, { max, required }) {
  if (value === undefined && !required) return;
  if (typeof value !== 'string') errors.push(`${label} must be a string`);
  else if (required && value.trim() === '') errors.push(`${label} is required`);
  else if (value.length > max) errors.push(`${label} must be at most ${max} characters`);
}

/** Validates the metadata fields shared by frontmatter, index entries and local presets. */
export function validatePresetMeta(meta, { requireDescription = true } = {}) {
  if (!isPlainObject(meta)) return ['preset must be an object'];
  const errors = [];
  if (!isValidPresetId(meta.id)) errors.push('id must match ^[a-z0-9][a-z0-9_-]{0,63}$');
  checkText(errors, 'title', meta.title, { max: MAX_TITLE_CHARS, required: true });
  checkText(errors, 'description', meta.description, {
    max: MAX_DESCRIPTION_CHARS,
    required: requireDescription,
  });
  checkText(errors, 'role', meta.role, { max: MAX_ROLE_CHARS, required: false });
  if (meta.mode !== undefined && !VALID_MODES.includes(meta.mode)) {
    errors.push(`mode must be one of: ${VALID_MODES.join(', ')}`);
  }
  if (meta.tags !== undefined) {
    if (!Array.isArray(meta.tags)) errors.push('tags must be a list');
    else if (!meta.tags.every((tag) => typeof tag === 'string' && TAG.test(tag))) {
      errors.push('each tag must match ^[a-z0-9][a-z0-9_-]{0,31}$');
    }
  }
  return errors;
}

/** @returns {{ valid: boolean, errors: string[] }} */
export function validateIndexJson(obj) {
  if (!isPlainObject(obj)) return { valid: false, errors: ['index must be an object'] };
  const errors = [];
  if (obj.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!Array.isArray(obj.presets)) {
    errors.push('presets must be an array');
    return { valid: false, errors };
  }

  const seen = new Set();
  obj.presets.forEach((entry, i) => {
    const entryErrors = validatePresetMeta(entry);
    if (isPlainObject(entry)) {
      if (entry.file !== `${entry.id}.md`) entryErrors.push('file must be "<id>.md"');
      if (entry.mode === undefined) entryErrors.push('mode is required');
      if (typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) {
        entryErrors.push('sha256 must be 64 lowercase hex characters');
      }
      if (!Number.isInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > MAX_PRESET_BYTES) {
        entryErrors.push(`bytes must be an integer between 1 and ${MAX_PRESET_BYTES}`);
      }
      if (seen.has(entry.id)) entryErrors.push('id is duplicated');
      seen.add(entry.id);
    }
    for (const error of entryErrors) errors.push(`presets[${i}]: ${error}`);
  });
  return { valid: errors.length === 0, errors };
}

/**
 * Validates a user-created preset and returns a copy containing only known fields.
 * @returns {{ valid: boolean, errors: string[], preset: object | null }}
 */
export function validateLocalPreset(input) {
  const errors = validatePresetMeta(input, { requireDescription: false });
  if (isPlainObject(input)) {
    if (typeof input.body !== 'string' || input.body.trim() === '') errors.push('body is required');
    else if (utf8ByteLength(input.body) > MAX_PRESET_BYTES) {
      errors.push(`body must be at most ${MAX_PRESET_BYTES} bytes`);
    }
  }
  if (errors.length > 0) return { valid: false, errors, preset: null };
  return {
    valid: true,
    errors,
    preset: {
      id: input.id,
      title: input.title.trim(),
      description: (input.description ?? '').trim(),
      role: (input.role ?? '').trim(),
      mode: input.mode ?? 'template',
      tags: [...(input.tags ?? [])],
      body: input.body,
    },
  };
}

const isBoolean = (value) => typeof value === 'boolean';
const SETTING_RULES = {
  enabled: [isBoolean, 'must be true or false'],
  activePlatform: [
    (v) => VALID_PLATFORMS.includes(v),
    `must be one of: ${VALID_PLATFORMS.join(', ')}`,
  ],
  repo: [isValidRepo, 'must look like "owner/repo"'],
  ref: [isValidRef, 'must be a valid branch, tag or commit SHA'],
  syncTtlSeconds: [
    (v) => Number.isInteger(v) && v >= MIN_SYNC_TTL_SECONDS && v <= MAX_SYNC_TTL_SECONDS,
    `must be an integer between ${MIN_SYNC_TTL_SECONDS} and ${MAX_SYNC_TTL_SECONDS}`,
  ],
  autoSync: [isBoolean, 'must be true or false'],
  autoReplaceOnSend: [isBoolean, 'must be true or false'],
  defaultPresetId: [isValidPresetId, 'must be a valid preset id'],
  maxPromptChars: [(v) => Number.isSafeInteger(v) && v >= 0, 'must be a non-negative integer'],
  toolbarCollapsed: [isBoolean, 'must be true or false'],
};

/** @returns {{ valid: boolean, errors: string[] }} */
export function validateSettingsPatch(patch) {
  if (!isPlainObject(patch)) return { valid: false, errors: ['settings patch must be an object'] };
  const errors = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(SETTING_RULES, key)) errors.push(`unknown setting "${key}"`);
    else if (!SETTING_RULES[key][0](value)) errors.push(`${key} ${SETTING_RULES[key][1]}`);
  }
  return { valid: errors.length === 0, errors };
}

/** Merges stored settings over the defaults, dropping anything invalid. */
export function normalizeSettings(stored) {
  const settings = { ...DEFAULT_SETTINGS };
  if (!isPlainObject(stored)) return settings;
  for (const [key, [isValid]] of Object.entries(SETTING_RULES)) {
    if (Object.hasOwn(stored, key) && isValid(stored[key])) settings[key] = stored[key];
  }
  return settings;
}
