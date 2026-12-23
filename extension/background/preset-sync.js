import {
  FAILURE_BACKOFF_MS,
  FETCH_TIMEOUT_MS,
  MAX_INDEX_BYTES,
  MAX_PRESET_BYTES,
  RAW_GITHUB_ORIGIN,
  STORAGE_KEYS,
} from '../core/constants.js';
import { parsePresetMarkdown } from '../core/frontmatter.js';
import {
  buildRawUrl,
  isValidPresetId,
  normalizeSettings,
  utf8ByteLength,
  validateIndexJson,
  validateLocalPreset,
  validateSettingsPatch,
} from '../core/validator.js';

const DOWNLOAD_CONCURRENCY = 6;
const EMPTY_SYNC_META = Object.freeze({ lastAttemptAt: 0, lastError: null, warnings: [] });

export async function sha256Hex(data) {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** ignoreBOM keeps a leading BOM in the output, so it fails parsing instead of being hidden. */
const decodeUtf8 = (bytes) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

/** Reads a response body, aborting as soon as it exceeds the limit. */
async function readLimited(response, maxBytes, label) {
  const tooLarge = () => new Error(`${label} exceeds the ${maxBytes}-byte limit`);
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Turns verified preset bytes into the record used by the UI and the rewriter. */
function toPreset(entry, bytes) {
  const { meta, body } = parsePresetMarkdown(decodeUtf8(bytes));
  if (meta.id !== entry.id) throw new Error('frontmatter id does not match the index');
  if (body.trim() === '') throw new Error('preset body is empty');
  return {
    id: entry.id,
    title: entry.title,
    description: entry.description,
    role: entry.role ?? '',
    mode: entry.mode,
    tags: entry.tags ?? [],
    body: body.trimEnd(),
    sha256: entry.sha256,
    bytes: entry.bytes,
  };
}

/**
 * Checks bytes against their index entry (size, hash, encoding, structure) and parses them.
 * Throws on any mismatch.
 */
export async function verifyPreset(entry, bytes) {
  if (bytes.byteLength > MAX_PRESET_BYTES) {
    throw new Error(`exceeds the ${MAX_PRESET_BYTES}-byte limit`);
  }
  if ((await sha256Hex(bytes)) !== entry.sha256) throw new Error('SHA-256 mismatch');
  if (bytes.byteLength !== entry.bytes) throw new Error('size does not match the index');
  return toPreset(entry, bytes);
}

/**
 * Manages the three preset layers: local (highest priority), GitHub cache, bundled fallback.
 *
 * @param {object} deps
 * @param {{ get(key: string): Promise<object>, set(items: object): Promise<void> }} deps.storage
 * @param {() => Promise<object[]>} deps.loadBundled Resolves to the bundled preset records.
 */
export function createPresetSync({
  storage,
  loadBundled,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = FETCH_TIMEOUT_MS,
}) {
  let syncQueue = Promise.resolve();
  let writeQueue = Promise.resolve();
  let bundledPromise = null;

  // Both queues run tasks one at a time so that read-modify-write cycles cannot interleave.
  const enqueueSync = (task) => {
    const result = syncQueue.then(task);
    syncQueue = result.catch(() => {});
    return result;
  };
  const enqueueWrite = (task) => {
    const result = writeQueue.then(task);
    writeQueue = result.catch(() => {});
    return result;
  };

  const read = async (key) => (await storage.get(key))[key];

  const getSettings = async () => normalizeSettings(await read(STORAGE_KEYS.settings));

  /** A cache only counts if it was downloaded from the currently configured repository and ref. */
  async function getCache({ repo, ref }) {
    const cache = await read(STORAGE_KEYS.remoteCache);
    return cache?.repo === repo && cache?.ref === ref && Array.isArray(cache.presets)
      ? cache
      : null;
  }

  async function getAttempt({ repo, ref }) {
    const meta = await read(STORAGE_KEYS.syncMeta);
    return meta?.repo === repo && meta?.ref === ref ? meta : EMPTY_SYNC_META;
  }

  async function getLocalPresets() {
    const stored = (await read(STORAGE_KEYS.localPresets)) ?? {};
    return Object.values(stored);
  }

  function getBundled() {
    bundledPromise ??= loadBundled().catch((error) => {
      bundledPromise = null;
      console.warn('[RoleSchema] Could not load bundled presets:', errorMessage(error));
      return [];
    });
    return bundledPromise;
  }

  async function getMergedPresets() {
    const settings = await getSettings();
    const [bundled, cache, local] = await Promise.all([
      getBundled(),
      getCache(settings),
      getLocalPresets(),
    ]);
    const merged = new Map();
    for (const preset of bundled) merged.set(preset.id, { ...preset, source: 'bundled' });
    for (const preset of cache?.presets ?? []) merged.set(preset.id, { ...preset, source: 'github' });
    for (const preset of local) merged.set(preset.id, { ...preset, source: 'local' });
    return [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  async function getSyncMeta() {
    const settings = await getSettings();
    const [cache, attempt] = await Promise.all([getCache(settings), getAttempt(settings)]);
    return {
      repo: settings.repo,
      ref: settings.ref,
      lastCheckedAt: cache?.lastCheckedAt ?? 0,
      lastError: attempt.lastError,
      warnings: attempt.warnings,
      remoteCount: cache?.presets.length ?? 0,
    };
  }

  /** Runs one GET, including reading its body, under a single timeout. */
  async function request(url, headers, consume) {
    if (new URL(url).origin !== RAW_GITHUB_ORIGIN) throw new Error('Blocked request origin');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers,
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
      });
      return await consume(response);
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`Request timed out after ${timeoutMs} ms`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  function fetchIndex({ repo, ref }, etag) {
    const url = buildRawUrl(repo, ref, 'presets/index.json');
    return request(url, etag ? { 'If-None-Match': etag } : {}, async (response) => {
      if (response.status === 304 && etag) return null;
      if (response.status !== 200) throw new Error(`index.json returned HTTP ${response.status}`);
      const bytes = await readLimited(response, MAX_INDEX_BYTES, 'index.json');
      const index = JSON.parse(decodeUtf8(bytes));
      const { valid, errors } = validateIndexJson(index);
      if (!valid) throw new Error(`index.json is invalid: ${errors.slice(0, 3).join('; ')}`);
      return { entries: index.presets, etag: response.headers.get('etag') };
    });
  }

  function fetchPreset({ repo, ref }, entry) {
    const url = buildRawUrl(repo, ref, `presets/${entry.file}`);
    return request(url, {}, async (response) => {
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      return verifyPreset(entry, await readLimited(response, MAX_PRESET_BYTES, entry.file));
    });
  }

  async function downloadChanged(settings, entries, cache) {
    const previous = new Map((cache?.presets ?? []).map((preset) => [preset.id, preset]));
    const results = new Array(entries.length).fill(null);
    const warnings = [];
    let updatedCount = 0;
    let next = 0;

    const worker = async () => {
      while (next < entries.length) {
        const i = next;
        next += 1;
        const entry = entries[i];
        const old = previous.get(entry.id);
        if (old?.sha256 === entry.sha256) {
          results[i] = {
            ...old,
            title: entry.title,
            description: entry.description,
            role: entry.role ?? '',
            mode: entry.mode,
            tags: entry.tags ?? [],
          };
          continue;
        }
        try {
          results[i] = await fetchPreset(settings, entry);
          updatedCount += 1;
        } catch (error) {
          // Keep the last version that passed verification, if there is one.
          results[i] = old ?? null;
          warnings.push(`${entry.id}: ${errorMessage(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: DOWNLOAD_CONCURRENCY }, worker));
    return { presets: results.filter(Boolean), warnings, updatedCount };
  }

  /** Performs one sync if due. Returns only what changed; never throws for remote failures. */
  async function syncOnce(force) {
    const settings = await getSettings();
    const { repo, ref } = settings;
    const cache = await getCache(settings);
    const attempt = await getAttempt(settings);
    const startedAt = now();

    if (!force) {
      const age = startedAt - (cache?.lastCheckedAt ?? 0);
      const isFresh = cache !== null && age >= 0 && age < settings.syncTtlSeconds * 1000;
      const sinceAttempt = startedAt - attempt.lastAttemptAt;
      const isBackingOff =
        attempt.lastError !== null && sinceAttempt >= 0 && sinceAttempt < FAILURE_BACKOFF_MS;
      if (isFresh || isBackingOff) return { status: 'fresh', updatedCount: 0 };
    }

    const saveAttempt = (lastError, warnings) =>
      storage.set({
        [STORAGE_KEYS.syncMeta]: { repo, ref, lastAttemptAt: startedAt, lastError, warnings },
      });

    try {
      const index = await fetchIndex(settings, force ? null : cache?.indexEtag);
      if (index === null) {
        await storage.set({ [STORAGE_KEYS.remoteCache]: { ...cache, lastCheckedAt: startedAt } });
        await saveAttempt(null, []);
        return { status: 'not_modified', updatedCount: 0 };
      }

      const { presets, warnings, updatedCount } = await downloadChanged(
        settings,
        index.entries,
        cache,
      );
      await storage.set({
        [STORAGE_KEYS.remoteCache]: {
          repo,
          ref,
          // After a partial sync the ETag is dropped; otherwise a 304 would hide the failed files.
          indexEtag: warnings.length === 0 ? index.etag : null,
          lastCheckedAt: startedAt,
          presets,
        },
      });
      await saveAttempt(null, warnings);
      for (const warning of warnings) console.warn('[RoleSchema] Skipped preset', warning);
      return { status: warnings.length === 0 ? 'updated' : 'partial', updatedCount };
    } catch (error) {
      await saveAttempt(errorMessage(error), []);
      return { status: 'error', updatedCount: 0 };
    }
  }

  async function ensureFreshPresets({ force = false } = {}) {
    const result = await enqueueSync(() => syncOnce(force));
    const [presets, syncMeta] = await Promise.all([getMergedPresets(), getSyncMeta()]);
    return { ...result, presets, syncMeta };
  }

  async function getBootstrap() {
    const [settings, presets, syncMeta] = await Promise.all([
      getSettings(),
      getMergedPresets(),
      getSyncMeta(),
    ]);
    return { settings, presets, syncMeta };
  }

  function updateSettings(patch) {
    return enqueueWrite(async () => {
      const { valid, errors } = validateSettingsPatch(patch);
      if (!valid) throw new Error(errors.join('; '));
      const settings = { ...(await getSettings()), ...patch };
      await storage.set({ [STORAGE_KEYS.settings]: settings });
      return settings;
    });
  }

  async function upsertLocalPreset(input) {
    await enqueueWrite(async () => {
      const { valid, errors, preset } = validateLocalPreset(input);
      if (!valid) throw new Error(errors.join('; '));
      const record = {
        ...preset,
        sha256: await sha256Hex(new TextEncoder().encode(preset.body)),
        bytes: utf8ByteLength(preset.body),
      };
      const stored = (await read(STORAGE_KEYS.localPresets)) ?? {};
      await storage.set({ [STORAGE_KEYS.localPresets]: { ...stored, [preset.id]: record } });
    });
    return getMergedPresets();
  }

  async function deleteLocalPreset(id) {
    await enqueueWrite(async () => {
      if (!isValidPresetId(id)) throw new Error('Invalid preset id');
      const stored = { ...((await read(STORAGE_KEYS.localPresets)) ?? {}) };
      if (!Object.hasOwn(stored, id)) throw new Error(`No local preset named "${id}"`);
      delete stored[id];
      await storage.set({ [STORAGE_KEYS.localPresets]: stored });
    });
    return getMergedPresets();
  }

  return {
    getSettings,
    getMergedPresets,
    getSyncMeta,
    getBootstrap,
    ensureFreshPresets,
    updateSettings,
    upsertLocalPreset,
    deleteLocalPreset,
  };
}
