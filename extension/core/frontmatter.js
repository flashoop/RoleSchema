/**
 * Minimal frontmatter parser for preset files. It supports the subset of YAML that presets use:
 * `key: value`, quoted scalars, inline arrays and block lists. Anything else is an error rather
 * than a silent misread.
 */

const KEY_LINE = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const LIST_ITEM = /^[ \t]*-[ \t]+(.*)$/;

function fail(lineNumber, message) {
  throw new Error(`Invalid frontmatter at line ${lineNumber}: ${message}`);
}

function parseScalar(raw, lineNumber) {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    if (value.length < 2 || value.at(-1) !== quote) fail(lineNumber, 'unterminated quoted value');
    return value.slice(1, -1);
  }
  return value;
}

function parseInlineArray(raw, lineNumber) {
  if (!raw.endsWith(']')) fail(lineNumber, 'unterminated inline array');
  const inner = raw.slice(1, -1);
  if (inner.trim() === '') return [];

  const parts = [];
  let current = '';
  let quote = null;
  for (const char of inner) {
    if (quote) {
      if (char === quote) quote = null;
      current += char;
    } else if ((char === '"' || char === "'") && current.trim() === '') {
      quote = char;
      current += char;
    } else if (char === ',') {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (quote) fail(lineNumber, 'unterminated quoted value');
  parts.push(current);

  return parts.map((part) => {
    if (part.trim() === '') fail(lineNumber, 'empty array item');
    return parseScalar(part, lineNumber);
  });
}

/**
 * @param {string} rawText
 * @returns {{ meta: Record<string, string | string[]>, body: string }}
 */
export function parsePresetMarkdown(rawText) {
  if (typeof rawText !== 'string') throw new TypeError('Preset content must be a string');
  if (!rawText.startsWith('---\n')) return { meta: {}, body: rawText };

  const lines = rawText.split('\n');
  const end = lines.indexOf('---', 1);
  if (end === -1) throw new Error('Invalid frontmatter: missing closing "---" line');

  const meta = {};
  let listKey = null; // Key with an empty value, which may be followed by "- item" lines.
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    const lineNumber = i + 1;
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;

    const item = LIST_ITEM.exec(line);
    if (item) {
      if (listKey === null) fail(lineNumber, 'list item without a parent key');
      if (item[1].trim() === '') fail(lineNumber, 'empty list item');
      if (!Array.isArray(meta[listKey])) meta[listKey] = [];
      meta[listKey].push(parseScalar(item[1], lineNumber));
      continue;
    }

    const pair = KEY_LINE.exec(line);
    if (!pair) fail(lineNumber, 'expected "key: value"');
    const key = pair[1];
    const value = (pair[2] ?? '').trim();
    if (Object.hasOwn(meta, key)) fail(lineNumber, `duplicate key "${key}"`);
    if (/^[|>][+-]?\d*$/.test(value)) fail(lineNumber, 'multi-line scalars are not supported');

    listKey = value === '' ? key : null;
    meta[key] = value.startsWith('[')
      ? parseInlineArray(value, lineNumber)
      : parseScalar(value, lineNumber);
  }

  const body = lines.slice(end + 1).join('\n').replace(/^(?:[ \t]*\n)+/, '');
  return { meta, body };
}
