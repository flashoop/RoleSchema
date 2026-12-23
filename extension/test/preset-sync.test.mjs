import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { createPresetSync, sha256Hex } from '../background/preset-sync.js';
import {
  FAILURE_BACKOFF_MS,
  MAX_INDEX_BYTES,
  MAX_PRESET_BYTES,
  STORAGE_KEYS,
} from '../core/constants.js';

const BASE = 'https://raw.githubusercontent.com/flashoop/RoleSchema/main/presets/';
const TTL_MS = 300_000;

const markdown = (id, body) => `---\nid: ${id}\ntitle: ${id}\ndescription: d\n---\n${body}\n`;

function indexEntry(id, content, overrides = {}) {
  const bytes = Buffer.from(content);
  return {
    id,
    file: `${id}.md`,
    title: `${id} title`,
    description: 'd',
    mode: 'template',
    tags: [],
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    ...overrides,
  };
}

/** An in-memory GitHub repository, storage area and clock around one preset manager. */
function setup() {
  const world = {
    time: 1_000_000_000,
    files: {}, // id -> content served for <id>.md
    overrides: {}, // id -> index entry overrides
    etag: '"v1"',
    intercept: null, // Optional (url, init) => Response, consulted first.
    requests: [],
    store: {},
  };
  const storage = {
    get: async (key) => (key in world.store ? { [key]: structuredClone(world.store[key]) } : {}),
    set: async (items) => void Object.assign(world.store, structuredClone(items)),
  };
  const fetchImpl = async (url, init) => {
    world.requests.push({ url, headers: init.headers });
    const intercepted = await world.intercept?.(url, init);
    if (intercepted) return intercepted;
    assert.ok(url.startsWith(BASE), url);
    const name = url.slice(BASE.length);
    if (name === 'index.json') {
      if (init.headers['If-None-Match'] === world.etag) return new Response(null, { status: 304 });
      const presets = Object.entries(world.files).map(([id, content]) =>
        indexEntry(id, content, world.overrides[id]),
      );
      return new Response(JSON.stringify({ schemaVersion: 1, presets }), {
        headers: { etag: world.etag },
      });
    }
    const content = world.files[name.replace(/\.md$/, '')];
    return content === undefined ? new Response('', { status: 404 }) : new Response(content);
  };
  const bundled = ['default', 'offline'].map((id) => ({
    id, title: id, description: '', role: '', mode: 'template', tags: [], body: 'bundled', sha256: '', bytes: 7,
  }));
  const sync = createPresetSync({
    storage,
    fetchImpl,
    loadBundled: async () => bundled,
    now: () => world.time,
    timeoutMs: 50,
  });
  return {
    world,
    sync,
    takeRequests: () => world.requests.splice(0).map(({ url }) => url.slice(BASE.length)),
  };
}

const find = (presets, id) => presets.find((preset) => preset.id === id);

test('sha256Hex matches the reference digest', async () => {
  const expected = createHash('sha256').update('abc').digest('hex');
  assert.equal(await sha256Hex(new TextEncoder().encode('abc')), expected);
});

test('first sync downloads, verifies and caches every preset', async () => {
  const { world, sync, takeRequests } = setup();
  world.files = { default: markdown('default', 'remote body'), extra: markdown('extra', 'more') };
  const result = await sync.ensureFreshPresets();

  assert.equal(result.status, 'updated');
  assert.equal(result.updatedCount, 2);
  assert.deepEqual(takeRequests().sort(), ['default.md', 'extra.md', 'index.json']);
  const preset = find(result.presets, 'default');
  assert.equal(preset.source, 'github');
  assert.equal(preset.body, 'remote body');
  assert.equal(preset.title, 'default title');
  assert.equal(find(result.presets, 'offline').source, 'bundled');
  assert.equal(result.syncMeta.remoteCount, 2);
  assert.equal(result.syncMeta.lastCheckedAt, world.time);
  assert.equal(world.store[STORAGE_KEYS.remoteCache].indexEtag, '"v1"');
});

test('a fresh cache is served without any request until the TTL expires', async () => {
  const { world, sync, takeRequests } = setup();
  world.files = { default: markdown('default', 'x') };
  await sync.ensureFreshPresets();
  takeRequests();
  world.time += TTL_MS - 1;
  assert.equal((await sync.ensureFreshPresets()).status, 'fresh');
  assert.deepEqual(takeRequests(), []);
});

test('304 Not Modified only refreshes the check time', async () => {
  const { world, sync, takeRequests } = setup();
  world.files = { default: markdown('default', 'x') };
  await sync.ensureFreshPresets();
  takeRequests();
  world.time += TTL_MS;
  const result = await sync.ensureFreshPresets();
  assert.equal(result.status, 'not_modified');
  assert.equal(result.updatedCount, 0);
  assert.equal(result.syncMeta.lastCheckedAt, world.time);
  assert.equal(find(result.presets, 'default').body, 'x');
  assert.deepEqual(takeRequests(), ['index.json']);
});

test('force ignores the TTL and sends no ETag', async () => {
  const { world, sync } = setup();
  world.files = { default: markdown('default', 'x') };
  await sync.ensureFreshPresets();
  world.requests.length = 0;
  const result = await sync.ensureFreshPresets({ force: true });
  assert.equal(result.updatedCount, 0);
  assert.equal(world.requests.length, 1);
  assert.deepEqual(world.requests[0].headers, {});
});

test('only presets whose hash changed are downloaded again', async () => {
  const { world, sync, takeRequests } = setup();
  world.files = { a: markdown('a', '1'), b: markdown('b', '1'), c: markdown('c', '1') };
  await sync.ensureFreshPresets();
  takeRequests();

  world.time += TTL_MS;
  world.etag = '"v2"';
  world.files = { a: markdown('a', '1'), b: markdown('b', '2'), d: markdown('d', '1') };
  const result = await sync.ensureFreshPresets();
  assert.deepEqual(takeRequests().sort(), ['b.md', 'd.md', 'index.json']);
  assert.equal(result.updatedCount, 2);
  assert.equal(find(result.presets, 'b').body, '2');
  assert.equal(find(result.presets, 'c'), undefined, 'removed upstream');
});

test('a SHA-256 mismatch is rejected and retried on the next sync', async () => {
  const { world, sync } = setup();
  world.files = { good: markdown('good', 'x'), evil: markdown('evil', 'tampered') };
  world.overrides = { evil: { sha256: '0'.repeat(64) } };
  const result = await sync.ensureFreshPresets();
  assert.equal(result.status, 'partial');
  assert.equal(find(result.presets, 'evil'), undefined);
  assert.equal(find(result.presets, 'good').source, 'github');
  assert.match(result.syncMeta.warnings[0], /evil: SHA-256 mismatch/);

  world.time += TTL_MS;
  world.overrides = {};
  const retry = await sync.ensureFreshPresets();
  assert.equal(retry.updatedCount, 1);
  assert.equal(find(retry.presets, 'evil').body, 'tampered');
  assert.deepEqual(retry.syncMeta.warnings, []);
});

test('a failed update keeps the last verified version', async () => {
  const { world, sync } = setup();
  world.files = { a: markdown('a', 'old') };
  await sync.ensureFreshPresets();
  world.files = { a: markdown('a', 'new') };
  world.overrides = { a: { sha256: '0'.repeat(64) } };
  const result = await sync.ensureFreshPresets({ force: true });
  assert.equal(find(result.presets, 'a').body, 'old');
});

test('files over 128 KiB are rejected, with or without Content-Length', async () => {
  const oversized = markdown('big', 'x'.repeat(MAX_PRESET_BYTES));
  for (const headers of [{}, { 'content-length': String(oversized.length) }]) {
    const { world, sync } = setup();
    world.files = { big: oversized };
    world.overrides = { big: { bytes: 100 } };
    world.intercept = (url) => (url.endsWith('big.md') ? new Response(oversized, { headers }) : null);
    const result = await sync.ensureFreshPresets();
    assert.equal(find(result.presets, 'big'), undefined);
    assert.match(result.syncMeta.warnings[0], /131072-byte limit/);
  }
});

test('invalid UTF-8, a mismatched id and an empty body are rejected', async () => {
  const contents = {
    a: Buffer.concat([Buffer.from(markdown('a', 'x')), Buffer.from([0xff])]),
    b: Buffer.from(markdown('other', 'x')),
    c: Buffer.from(markdown('c', '')),
  };
  const { world, sync } = setup();
  world.files = contents;
  const result = await sync.ensureFreshPresets();
  assert.equal(result.syncMeta.remoteCount, 0);
  assert.equal(result.syncMeta.warnings.length, 3);
});

test('an invalid or oversized index leaves the cache untouched', async () => {
  const bodies = ['not json', '{"schemaVersion":2,"presets":[]}', ' '.repeat(MAX_INDEX_BYTES + 1)];
  for (const body of bodies) {
    const { world, sync } = setup();
    world.files = { a: markdown('a', 'x') };
    await sync.ensureFreshPresets();
    const before = structuredClone(world.store[STORAGE_KEYS.remoteCache]);
    world.intercept = () => new Response(body);
    const result = await sync.ensureFreshPresets({ force: true });
    assert.equal(result.status, 'error');
    assert.ok(result.syncMeta.lastError);
    assert.deepEqual(world.store[STORAGE_KEYS.remoteCache], before);
  }
});

test('network errors, 404s and timeouts fall back to the cache', async () => {
  const hang = (url, { signal }) =>
    new Promise((_, reject) => {
      // Keeps the event loop alive, since the timeout's own effect is what is being tested.
      const keepAlive = setTimeout(() => {}, 5000);
      signal.addEventListener('abort', () => {
        clearTimeout(keepAlive);
        reject(signal.reason);
      });
    });
  const failures = [
    [() => { throw new TypeError('Failed to fetch'); }, /Failed to fetch/],
    [() => new Response('', { status: 404 }), /HTTP 404/],
    [hang, /timed out/],
  ];
  for (const [intercept, message] of failures) {
    const { world, sync } = setup();
    world.files = { a: markdown('a', 'cached') };
    await sync.ensureFreshPresets();
    world.intercept = intercept;
    const result = await sync.ensureFreshPresets({ force: true });
    assert.equal(result.status, 'error');
    assert.match(result.syncMeta.lastError, message);
    assert.equal(find(result.presets, 'a').body, 'cached');
  }
});

test('without a cache, failures fall back to bundled presets and back off', async () => {
  const { world, sync, takeRequests } = setup();
  world.intercept = () => { throw new TypeError('offline'); };
  const result = await sync.ensureFreshPresets();
  assert.deepEqual(result.presets.map(({ id, source }) => [id, source]), [
    ['default', 'bundled'],
    ['offline', 'bundled'],
  ]);
  assert.equal(takeRequests().length, 1);
  world.time += FAILURE_BACKOFF_MS - 1;
  await sync.ensureFreshPresets();
  assert.equal(takeRequests().length, 0);
  world.time += 1;
  await sync.ensureFreshPresets();
  assert.equal(takeRequests().length, 1);
});

test('concurrent syncs share one download', async () => {
  const { world, sync, takeRequests } = setup();
  world.files = { a: markdown('a', 'x') };
  await Promise.all([sync.ensureFreshPresets(), sync.ensureFreshPresets()]);
  assert.equal(takeRequests().length, 2);
});

test('changing the repository stops using the old cache and its ETag', async () => {
  const { world, sync } = setup();
  world.files = { a: markdown('a', 'x') };
  await sync.ensureFreshPresets();
  await sync.updateSettings({ repo: 'someone/else' });
  assert.equal(find(await sync.getMergedPresets(), 'a'), undefined);
  world.requests.length = 0;
  world.intercept = () => new Response('', { status: 404 });
  await sync.ensureFreshPresets();
  assert.ok(world.requests[0].url.startsWith('https://raw.githubusercontent.com/someone/else/main/'));
  assert.deepEqual(world.requests[0].headers, {});
});

test('local presets override remote ones and can be deleted', async () => {
  const { world, sync } = setup();
  world.files = { default: markdown('default', 'remote') };
  await sync.ensureFreshPresets();
  let presets = await sync.upsertLocalPreset({ id: 'default', title: 'Mine', body: 'local' });
  assert.equal(find(presets, 'default').source, 'local');
  assert.equal(find(presets, 'default').body, 'local');
  assert.equal(presets.filter(({ id }) => id === 'default').length, 1);

  await sync.ensureFreshPresets({ force: true });
  assert.equal(find(await sync.getMergedPresets(), 'default').source, 'local');

  presets = await sync.deleteLocalPreset('default');
  assert.equal(find(presets, 'default').source, 'github');
  await assert.rejects(sync.deleteLocalPreset('default'), /No local preset/);
  await assert.rejects(sync.upsertLocalPreset({ id: 'x', title: 'X', body: '' }), /body is required/);
});

test('concurrent local writes do not overwrite each other', async () => {
  const { sync } = setup();
  await Promise.all(
    ['x', 'y', 'z'].map((id) => sync.upsertLocalPreset({ id, title: id, body: id })),
  );
  const { presets } = await sync.getBootstrap();
  assert.deepEqual(presets.filter((p) => p.source === 'local').map((p) => p.id), ['x', 'y', 'z']);
});

test('invalid settings are rejected and not stored', async () => {
  const { world, sync } = setup();
  await assert.rejects(sync.updateSettings({ repo: '../evil' }), /repo/);
  assert.equal(world.store[STORAGE_KEYS.settings], undefined);
  assert.equal((await sync.updateSettings({ ref: 'dev' })).ref, 'dev');
});
