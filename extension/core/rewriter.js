import { ORIGINAL_TOKEN, VALID_MODES } from './constants.js';

/** Below this many characters a template's fixed text is too generic to identify a wrapped prompt. */
const MIN_WRAPPER_CHARS = 16;

/**
 * Recognizes a leading `/<preset-id>` followed by whitespace. Indentation on the first content
 * line is preserved when the command sits on its own line.
 * @param {string} inputText
 * @param {Iterable<string>} availableIds
 */
export function parseSlashCommand(inputText, availableIds) {
  const text = String(inputText ?? '');
  const match = /^\/([a-z0-9][a-z0-9_-]{0,63})(?:\s*\n|\s+)/.exec(text);
  if (!match || !new Set(availableIds).has(match[1])) {
    return { matchedId: null, strippedText: text };
  }
  return { matchedId: match[1], strippedText: text.slice(match[0].length) };
}

/** The configured preset, or a sensible substitute if it no longer exists. */
export function selectPreset(presets, id) {
  return (
    presets.find((preset) => preset.id === id) ??
    presets.find((preset) => preset.id === 'default') ??
    presets[0] ??
    null
  );
}

/** Combines a prompt with a preset template. Never truncates: over-limit results are refused. */
export function rewritePrompt({ original, templateBody, mode = 'template', maxPromptChars = 0 }) {
  const source = original === null || original === undefined ? '' : String(original);
  if (typeof templateBody !== 'string' || templateBody.trim() === '') {
    return { replaced: false, reason: 'empty_template', text: source };
  }
  if (!VALID_MODES.includes(mode)) {
    return { replaced: false, reason: 'invalid_mode', text: source };
  }

  const modeUsed = mode === 'template' && !templateBody.includes(ORIGINAL_TOKEN) ? 'append' : mode;
  const isEmpty = source.trim() === '';
  let text;
  if (modeUsed === 'template') {
    // split/join is literal; String.prototype.replace would expand "$&" and "$1" in the prompt.
    text = templateBody.split(ORIGINAL_TOKEN).join(source);
  } else if (modeUsed === 'prepend') {
    text = isEmpty ? templateBody : `${templateBody}\n\n${source}`;
  } else if (modeUsed === 'append') {
    text = isEmpty ? templateBody : `${source}\n\n${templateBody}`;
  } else {
    text = templateBody;
  }

  if (maxPromptChars > 0 && text.length > maxPromptChars) {
    return { replaced: false, reason: 'exceeds_max_chars', text: source };
  }
  return { replaced: true, text, modeUsed };
}

/** Collapses whitespace, because editors do not round-trip line breaks and spaces exactly. */
export function canonicalizePrompt(text) {
  return String(text ?? '').replace(/[\u200B\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
}

/** Synchronous FNV-1a (32-bit) over UTF-16 code units. For change detection, not security. */
export function fingerprintText(text) {
  const value = String(text ?? '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    hash = Math.imul(hash ^ (unit & 0xff), 0x01000193);
    hash = Math.imul(hash ^ (unit >>> 8), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * True if `text` already carries the preset's fixed text. Unlike the fingerprint, this still
 * holds after the user edits a rewritten prompt, so it does not get wrapped a second time.
 */
export function isWrappedBy(text, { body, mode = 'template' }) {
  const value = canonicalizePrompt(text);
  let prefix = '';
  let suffix = '';
  if (mode === 'template' && body.includes(ORIGINAL_TOKEN)) {
    const parts = body.split(ORIGINAL_TOKEN);
    prefix = canonicalizePrompt(parts[0]);
    suffix = canonicalizePrompt(parts.at(-1));
  } else if (mode === 'prepend') {
    prefix = canonicalizePrompt(body);
  } else if (mode === 'replace') {
    return value === canonicalizePrompt(body);
  } else {
    suffix = canonicalizePrompt(body);
  }
  const fixedLength = prefix.length + suffix.length;
  return (
    fixedLength >= MIN_WRAPPER_CHARS &&
    value.length >= fixedLength &&
    value.startsWith(prefix) &&
    value.endsWith(suffix)
  );
}
