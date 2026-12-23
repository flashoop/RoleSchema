#!/usr/bin/env node
/**
 * Validates presets/*.md, generates presets/index.json and mirrors both into
 * extension/bundled-presets/.
 *
 *   node scripts/build-presets-index.mjs            write the generated files
 *   node scripts/build-presets-index.mjs --check    verify them without touching the disk
 *   ... --root <dir>                                operate on another checkout
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { MAX_INDEX_BYTES, MAX_PRESET_BYTES } from '../extension/core/constants.js';
import { parsePresetMarkdown } from '../extension/core/frontmatter.js';
import {
  isValidPresetId,
  validateIndexJson,
  validatePresetMeta,
} from '../extension/core/validator.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KNOWN_KEYS = new Set(['id', 'title', 'description', 'role', 'mode', 'tags']);

/** Returns the index entry for one preset file, or throws with the reason it is invalid. */
export function buildEntry(fileName, buffer) {
  const id = fileName.slice(0, -'.md'.length);
  if (!isValidPresetId(id)) {
    throw new Error('file name must match ^[a-z0-9][a-z0-9_-]{0,63}\\.md$');
  }
  if (buffer.byteLength > MAX_PRESET_BYTES) {
    throw new Error(`file is ${buffer.byteLength} bytes; the limit is ${MAX_PRESET_BYTES}`);
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    throw new Error('file is not valid UTF-8');
  }
  if (text.startsWith('\uFEFF')) throw new Error('file must not start with a byte order mark');
  if (text.includes('\r')) throw new Error('file must use LF line endings; convert CRLF to LF');
  if (!text.startsWith('---\n')) throw new Error('file must start with a "---" frontmatter block');

  const { meta, body } = parsePresetMarkdown(text);
  const errors = validatePresetMeta(meta);
  for (const key of Object.keys(meta)) {
    if (!KNOWN_KEYS.has(key)) errors.push(`unknown frontmatter key "${key}"`);
  }
  if (meta.id !== id) errors.push(`id must equal the file name "${id}"`);
  if (body.trim() === '') errors.push('body must not be empty');
  if (errors.length > 0) throw new Error(errors.join('; '));

  return {
    id,
    file: fileName,
    title: meta.title,
    description: meta.description,
    ...(meta.role ? { role: meta.role } : {}),
    mode: meta.mode ?? 'template',
    tags: meta.tags ?? [],
    sha256: createHash('sha256').update(buffer).digest('hex'),
    bytes: buffer.byteLength,
  };
}

async function listFiles(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readOrNull(file) {
  try {
    return await readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Reads and validates every preset, returning the exact files the bundle must contain. */
async function collect(presetsDir) {
  const errors = [];
  const entries = [];
  const files = new Map();
  for (const name of (await listFiles(presetsDir)).filter((n) => n.toLowerCase().endsWith('.md'))) {
    const buffer = await readFile(path.join(presetsDir, name));
    try {
      entries.push(buildEntry(name, buffer));
      files.set(name, buffer);
    } catch (error) {
      errors.push(`presets/${name}: ${error.message}`);
    }
  }
  if (errors.length === 0 && entries.length === 0) errors.push('presets/: no preset files found');

  entries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const index = { schemaVersion: 1, presets: entries };
  const indexBuffer = Buffer.from(`${JSON.stringify(index, null, 2)}\n`, 'utf8');
  if (errors.length === 0) {
    errors.push(...validateIndexJson(index).errors);
    if (indexBuffer.byteLength > MAX_INDEX_BYTES) {
      errors.push(`presets/index.json would exceed ${MAX_INDEX_BYTES} bytes`);
    }
  }
  files.set('index.json', indexBuffer);
  return { errors, files, count: entries.length };
}

/** @returns {Promise<{ ok: boolean, errors: string[], count: number }>} */
export async function run({ root = REPO_ROOT, check = false } = {}) {
  const presetsDir = path.join(root, 'presets');
  const bundledDir = path.join(root, 'extension', 'bundled-presets');
  const { errors, files, count } = await collect(presetsDir);
  if (errors.length > 0) return { ok: false, errors, count };

  if (check) {
    const compare = async (label, file, expected) => {
      const actual = await readOrNull(file);
      if (actual === null) errors.push(`${label} is missing`);
      else if (!actual.equals(expected)) errors.push(`${label} is out of date`);
    };
    await compare('presets/index.json', path.join(presetsDir, 'index.json'), files.get('index.json'));
    for (const [name, expected] of files) {
      await compare(`extension/bundled-presets/${name}`, path.join(bundledDir, name), expected);
    }
    for (const name of await listFiles(bundledDir)) {
      if (!files.has(name)) errors.push(`extension/bundled-presets/${name} is not a known preset`);
    }
    return { ok: errors.length === 0, errors, count };
  }

  await writeFile(path.join(presetsDir, 'index.json'), files.get('index.json'));
  await mkdir(bundledDir, { recursive: true });
  for (const name of await listFiles(bundledDir)) {
    if (name.endsWith('.md')) await rm(path.join(bundledDir, name));
  }
  for (const [name, buffer] of files) await writeFile(path.join(bundledDir, name), buffer);
  return { ok: true, errors, count };
}

async function main() {
  const { values } = parseArgs({
    options: { check: { type: 'boolean', default: false }, root: { type: 'string' } },
  });
  const root = values.root ? path.resolve(values.root) : REPO_ROOT;
  const { ok, errors, count } = await run({ root, check: values.check });
  if (!ok) {
    for (const error of errors) console.error(`error: ${error}`);
    if (values.check) console.error('Fix the errors above, then run "npm run presets:index".');
    process.exit(1);
  }
  console.log(
    values.check
      ? `OK: ${count} presets match presets/index.json and extension/bundled-presets/.`
      : `Wrote presets/index.json and synced ${count} presets to extension/bundled-presets/.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
