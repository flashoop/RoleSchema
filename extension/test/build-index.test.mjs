import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MAX_PRESET_BYTES, PLATFORMS } from '../core/constants.js';
import { validateIndexJson } from '../core/validator.js';
import { run } from '../../scripts/build-presets-index.mjs';

const EXTENSION_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(EXTENSION_DIR, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-presets-index.mjs');

const preset = (id, extra = '') =>
  `---\nid: ${id}\ntitle: Title ${id}\ndescription: About ${id}\n${extra}---\nBody {{original}}\n`;

async function project(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'roleschema-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'presets'));
  for (const [name, content] of Object.entries(files)) {
    await writeFile(path.join(root, 'presets', name), content);
  }
  return root;
}

const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

test('generates a sorted, deterministic index and mirrors it into the bundle', async (t) => {
  const root = await project(t, {
    'zeta.md': preset('zeta', 'role: Tester\nmode: append\ntags: [a, b]\n'),
    'alpha.md': preset('alpha'),
  });
  assert.deepEqual(await run({ root }), { ok: true, errors: [], count: 2 });

  const raw = await readFile(path.join(root, 'presets/index.json'), 'utf8');
  const index = JSON.parse(raw);
  assert.ok(validateIndexJson(index).valid);
  assert.deepEqual(index.presets.map(({ id }) => id), ['alpha', 'zeta']);
  assert.deepEqual(index.presets[1], {
    id: 'zeta',
    file: 'zeta.md',
    title: 'Title zeta',
    description: 'About zeta',
    role: 'Tester',
    mode: 'append',
    tags: ['a', 'b'],
    sha256: createHash('sha256').update(preset('zeta', 'role: Tester\nmode: append\ntags: [a, b]\n')).digest('hex'),
    bytes: index.presets[1].bytes,
  });

  const bundled = path.join(root, 'extension/bundled-presets');
  assert.deepEqual((await readdir(bundled)).sort(), ['alpha.md', 'index.json', 'zeta.md']);
  await run({ root });
  assert.equal(await readFile(path.join(root, 'presets/index.json'), 'utf8'), raw);
  assert.equal((await run({ root, check: true })).ok, true);
});

test('removed presets are cleaned out of the bundle', async (t) => {
  const root = await project(t, { 'a.md': preset('a'), 'b.md': preset('b') });
  await run({ root });
  await rm(path.join(root, 'presets/b.md'));
  assert.equal((await run({ root, check: true })).ok, false);
  await run({ root });
  assert.equal(existsSync(path.join(root, 'extension/bundled-presets/b.md')), false);
  assert.equal((await run({ root, check: true })).ok, true);
});

test('rejects invalid presets without writing anything', async (t) => {
  const cases = [
    ['Bad Name.md', preset('bad'), /file name must match/],
    ['a.md', preset('b'), /id must equal the file name/],
    ['a.md', '---\nid: a\ntitle: A\n---\nBody\n', /description/],
    ['a.md', '---\nid: a\ndescription: A\n---\nBody\n', /title/],
    ['a.md', preset('a', 'mode: wrong\n'), /mode must be one of/],
    ['a.md', preset('a', 'autor: x\n'), /unknown frontmatter key/],
    ['a.md', preset('a').replaceAll('\n', '\r\n'), /LF line endings/],
    ['a.md', `\uFEFF${preset('a')}`, /byte order mark/],
    ['a.md', 'No frontmatter\n', /must start with/],
    ['a.md', '---\nid: a\n', /missing closing/],
    ['a.md', '---\nid: a\ntitle: A\ndescription: A\n---\n\n', /body must not be empty/],
    ['a.md', Buffer.concat([Buffer.from(preset('a')), Buffer.from([0xc3])]), /not valid UTF-8/],
    ['a.md', preset('a') + 'x'.repeat(MAX_PRESET_BYTES), /the limit is 131072/],
  ];
  for (const [name, content, message] of cases) {
    const root = await project(t, { [name]: content });
    const { ok, errors } = await run({ root });
    assert.equal(ok, false, String(message));
    assert.match(errors.join('\n'), message);
    assert.equal(existsSync(path.join(root, 'presets/index.json')), false);
  }
});

test('--check detects tampering, never writes, and exits with status 1', async (t) => {
  const root = await project(t, { 'a.md': preset('a') });
  assert.equal(cli('--root', root, '--check').status, 1, 'not generated yet');
  assert.equal(existsSync(path.join(root, 'presets/index.json')), false);
  assert.equal(cli('--root', root).status, 0);
  assert.equal(cli('--root', root, '--check').status, 0);

  const targets = ['presets/a.md', 'presets/index.json', 'extension/bundled-presets/a.md',
    'extension/bundled-presets/index.json'];
  for (const target of targets) {
    const file = path.join(root, target);
    const original = await readFile(file);
    const tampered = Buffer.concat([original, Buffer.from('\n')]);
    await writeFile(file, tampered);
    const result = cli('--root', root, '--check');
    assert.equal(result.status, 1, target);
    assert.match(result.stderr, /out of date/);
    assert.deepEqual(await readFile(file), tampered);
    await writeFile(file, original);
  }
  await writeFile(path.join(root, 'extension/bundled-presets/stray.md'), 'x');
  assert.match(cli('--root', root, '--check').stderr, /stray\.md is not a known preset/);
});

test('the repository itself is in sync', async () => {
  assert.deepEqual((await run({ root: REPO_ROOT, check: true })).errors, []);
});

test('every file the extension references exists', async () => {
  const manifest = JSON.parse(await readFile(path.join(EXTENSION_DIR, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['storage', 'alarms']);
  // Exact matches: every platform host is covered and nothing broader is requested.
  const platformHosts = Object.values(PLATFORMS)
    .flatMap(({ hosts }) => hosts)
    .map((host) => `https://${host}/*`);
  assert.deepEqual(manifest.host_permissions, [
    ...platformHosts,
    'https://raw.githubusercontent.com/*',
  ]);
  assert.deepEqual(manifest.content_scripts.map(({ matches }) => matches), [platformHosts]);
  assert.deepEqual(manifest.web_accessible_resources.map(({ matches }) => matches), [platformHosts]);

  const pages = [manifest.action.default_popup, manifest.options_page];
  const references = [
    ...pages,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    manifest.background.service_worker,
    ...manifest.content_scripts.flatMap(({ js }) => js),
  ];
  for (const pattern of manifest.web_accessible_resources.flatMap(({ resources }) => resources)) {
    const [dir, glob] = pattern.split('/');
    assert.equal(glob, '*.js');
    const matches = (await readdir(path.join(EXTENSION_DIR, dir))).filter((n) => n.endsWith('.js'));
    assert.ok(matches.length > 0, pattern);
  }
  for (const page of pages) {
    const html = await readFile(path.join(EXTENSION_DIR, page), 'utf8');
    for (const [, target] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      references.push(path.join(path.dirname(page), target));
    }
  }
  const sources = (await readdir(EXTENSION_DIR, { recursive: true })).filter((n) => n.endsWith('.js'));
  for (const source of sources) {
    const code = await readFile(path.join(EXTENSION_DIR, source), 'utf8');
    for (const [, target] of code.matchAll(/from '(\.[^']+)'/g)) {
      references.push(path.join(path.dirname(source), target));
    }
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|\beval\s*\(|new Function/, source);
  }
  for (const file of references) assert.ok(existsSync(path.join(EXTENSION_DIR, file)), file);

  for (const [size, file] of Object.entries(manifest.icons)) {
    const png = await readFile(path.join(EXTENSION_DIR, file));
    assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
    assert.equal(png.readUInt32BE(16), Number(size));
    assert.equal(png.readUInt32BE(20), Number(size));
  }
});
