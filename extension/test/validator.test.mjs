import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_SETTINGS, MAX_PRESET_BYTES, VALID_PLATFORMS } from '../core/constants.js';
import {
  buildRawUrl,
  isValidPresetId,
  isValidRef,
  isValidRepo,
  normalizeSettings,
  validateIndexJson,
  validateLocalPreset,
  validateSettingsPatch,
} from '../core/validator.js';

const entry = (overrides = {}) => ({
  id: 'demo',
  file: 'demo.md',
  title: 'Demo',
  description: 'A demo',
  mode: 'template',
  tags: ['x'],
  sha256: 'a'.repeat(64),
  bytes: 10,
  ...overrides,
});

test('isValidPresetId', () => {
  for (const id of ['a', '0', 'code-review', 'a_b', 'a'.repeat(64)]) assert.ok(isValidPresetId(id), id);
  for (const id of ['', '-a', '_a', 'A', 'a b', 'a.md', '../a', 'a\n', 'a'.repeat(65), null, 1]) {
    assert.ok(!isValidPresetId(id), String(id));
  }
});

test('isValidRepo', () => {
  for (const repo of ['flashoop/RoleSchema', 'a/b.c', 'a_b/c-d']) assert.ok(isValidRepo(repo), repo);
  for (const repo of ['', 'a', 'a/', '/b', 'a/b/c', '../b', 'a/..', './b', 'a/.', 'a..b/c', 'a b/c',
    'a/b?x', 'a@evil.com/b', `${'a'.repeat(101)}/b`, undefined]) {
    assert.ok(!isValidRepo(repo), String(repo));
  }
});

test('isValidRef', () => {
  for (const ref of ['main', 'v1.2.3', 'feature/x', 'f'.repeat(40)]) assert.ok(isValidRef(ref), ref);
  for (const ref of ['', '..', 'a/../b', 'a//b', '/a', 'a/', './a', 'a/./b', 'a b', 'a#b', 'a%2e',
    'a'.repeat(129), null]) {
    assert.ok(!isValidRef(ref), String(ref));
  }
});

test('buildRawUrl only produces raw.githubusercontent.com URLs', () => {
  assert.equal(
    buildRawUrl('flashoop/RoleSchema', 'feature/x', 'presets/index.json'),
    'https://raw.githubusercontent.com/flashoop/RoleSchema/feature/x/presets/index.json',
  );
  const attacks = [
    ['../evil', 'main', 'a.md'],
    ['https://evil.com/x', 'main', 'a.md'],
    ['a@evil.com/b', 'main', 'a.md'],
    ['a/b', '../../c/d/main', 'a.md'],
    ['a/b', 'main', '../a.md'],
    ['a/b', 'main', 'presets/../../a.md'],
    ['a/b', 'main', './a.md'],
    ['a/b', 'main', '/a.md'],
    ['a/b', 'main', '//evil.com/a.md'],
    ['a/b', 'main', 'a.md?x=1'],
    ['a/b', 'main', '%2e%2e/a.md'],
    ['a/b', 'main', 'a\\b.md'],
    ['a/b', 'main', ''],
    ['a/b', 'main', undefined],
  ];
  for (const args of attacks) assert.throws(() => buildRawUrl(...args), /Invalid/, args.join(' | '));
});

test('validateIndexJson accepts a valid index', () => {
  assert.deepEqual(validateIndexJson({ schemaVersion: 1, presets: [entry()] }), {
    valid: true,
    errors: [],
  });
  assert.ok(validateIndexJson({ schemaVersion: 1, presets: [] }).valid);
});

test('validateIndexJson rejects a malformed container', () => {
  for (const value of [null, [], 'x', {}, { schemaVersion: 1 }, { schemaVersion: 2, presets: [] },
    { schemaVersion: '1', presets: [] }, { schemaVersion: 1, presets: {} },
    { schemaVersion: 1, presets: [null] }]) {
    assert.equal(validateIndexJson(value).valid, false, JSON.stringify(value));
  }
});

test('validateIndexJson rejects missing fields', () => {
  for (const key of ['id', 'file', 'title', 'description', 'mode', 'sha256', 'bytes']) {
    const { valid, errors } = validateIndexJson({
      schemaVersion: 1,
      presets: [entry({ [key]: undefined })],
    });
    assert.equal(valid, false, key);
    assert.match(errors.join('\n'), new RegExp(key));
  }
});

test('validateIndexJson rejects invalid values', () => {
  const invalid = [
    { sha256: 'A'.repeat(64) },
    { sha256: 'a'.repeat(63) },
    { sha256: 'g'.repeat(64) },
    { file: '../demo.md' },
    { file: 'other.md' },
    { mode: 'eval' },
    { bytes: 0 },
    { bytes: 1.5 },
    { bytes: MAX_PRESET_BYTES + 1 },
    { title: ' ' },
    { title: 'x'.repeat(81) },
    { description: 'x'.repeat(241) },
    { role: 5 },
    { tags: 'x' },
    { tags: ['Not Valid'] },
  ];
  for (const overrides of invalid) {
    const index = { schemaVersion: 1, presets: [entry(overrides)] };
    assert.equal(validateIndexJson(index).valid, false, JSON.stringify(overrides).slice(0, 80));
  }
  assert.equal(validateIndexJson({ schemaVersion: 1, presets: [entry(), entry()] }).valid, false);
});

test('validateLocalPreset normalizes input and drops unknown fields', () => {
  const { valid, preset } = validateLocalPreset({ id: 'me', title: ' Me ', body: 'Hi', source: 'x' });
  assert.ok(valid);
  assert.deepEqual(preset, {
    id: 'me', title: 'Me', description: '', role: '', mode: 'template', tags: [], body: 'Hi',
  });
  for (const input of [null, {}, { id: 'me', title: 'Me', body: '  ' }, { id: 'Me', title: 'x', body: 'x' },
    { id: 'me', title: '', body: 'x' }, { id: 'me', title: 'x', body: 'é'.repeat(MAX_PRESET_BYTES / 2 + 1) }]) {
    assert.equal(validateLocalPreset(input).valid, false);
  }
});

test('validateSettingsPatch and normalizeSettings', () => {
  assert.ok(validateSettingsPatch({ repo: 'a/b', ref: 'main', syncTtlSeconds: 60 }).valid);
  for (const patch of [null, { repo: 'nope' }, { ref: '../x' }, { syncTtlSeconds: 1 },
    { syncTtlSeconds: NaN }, { maxPromptChars: -1 }, { enabled: 'yes' }, { unknown: 1 },
    { constructor: 1 }]) {
    assert.equal(validateSettingsPatch(patch).valid, false, JSON.stringify(patch));
  }
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(normalizeSettings({ repo: 'bad', ref: 'dev', extra: 1 }), {
    ...DEFAULT_SETTINGS,
    ref: 'dev',
  });
});

test('activePlatform accepts only known platforms and defaults to ChatGPT', () => {
  assert.deepEqual(VALID_PLATFORMS, ['chatgpt', 'gemini', 'deepseek']);
  assert.equal(DEFAULT_SETTINGS.activePlatform, 'chatgpt');
  for (const activePlatform of VALID_PLATFORMS) {
    assert.ok(validateSettingsPatch({ activePlatform }).valid, activePlatform);
    assert.equal(normalizeSettings({ activePlatform }).activePlatform, activePlatform);
  }
  for (const activePlatform of ['claude', 'ChatGPT', '', 'constructor', null, ['gemini']]) {
    assert.equal(validateSettingsPatch({ activePlatform }).valid, false, String(activePlatform));
    assert.equal(normalizeSettings({ activePlatform }).activePlatform, 'chatgpt');
  }
  assert.equal(normalizeSettings({ enabled: true }).activePlatform, 'chatgpt', 'older settings');
});
