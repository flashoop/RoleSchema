/**
 * Everything that touches a chat site's own page lives in this file. The selectors for each
 * supported site are in PLATFORMS.
 */
import { PLATFORMS } from '../core/constants.js';
import { canonicalizePrompt, fingerprintText } from '../core/rewriter.js';

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
]);
const MAX_UNDO_ENTRIES = 20;
const SEND_RETRY_FRAMES = 20;

function firstMatch(root, selectors) {
  for (const selector of selectors) {
    const match = root.querySelector(selector);
    if (match) return match;
  }
  return null;
}

const BUTTON_SELECTOR = 'button, [role="button"]';
const MAX_COMPOSER_DEPTH = 8;
const NOT_SEND_LABEL = /attach|upload|file|search|think|voice|stop|附件|上传|文件|搜索|思考|语音|停止/i;

/** @param {string} platform A key of PLATFORMS, here and below. */
export const findEditor = (platform) => firstMatch(document, PLATFORMS[platform].editorSelectors);

/**
 * Finds the box holding the editor and its buttons. Falls back to the nearest ancestor with a
 * button, because class names on these sites are often generated.
 */
export function findComposer(editor, platform) {
  const matches = PLATFORMS[platform].composerSelectors
    .map((selector) => editor.parentElement?.closest(selector))
    .filter(Boolean);
  const complete = matches.find((element) => element.querySelector(BUTTON_SELECTOR));
  if (complete) return complete;

  let ancestor = editor.parentElement;
  for (let depth = 0; depth < MAX_COMPOSER_DEPTH; depth += 1) {
    if (!ancestor || ancestor === document.body) break;
    if (ancestor.querySelector(BUTTON_SELECTOR)) return ancestor;
    ancestor = ancestor.parentElement;
  }
  return matches[0] ?? editor;
}

/**
 * Accepts the composer's last button as the send control only if nothing marks it as something
 * else: toggles have text or a pressed state, and the attachment button sits by a file input.
 */
function findTrailingSendControl(composer) {
  const last = [...composer.querySelectorAll(BUTTON_SELECTOR)].at(-1);
  if (!last || last.textContent.trim() !== '') return null;
  const isOther =
    last.matches('[aria-pressed], [aria-checked], [aria-haspopup], [aria-expanded]') ||
    NOT_SEND_LABEL.test(`${last.getAttribute('aria-label') ?? ''} ${last.title}`) ||
    last.querySelector('input[type="file"]') !== null ||
    last.nextElementSibling?.matches('input[type="file"]');
  return isOther ? null : last;
}

/** Looks inside the composer first: other buttons on the page can also be labelled "Send". */
export function findSendButton(platform) {
  const { sendButtonSelectors, hasTrailingSendControl } = PLATFORMS[platform];
  const editor = findEditor(platform);
  const composer = editor && findComposer(editor, platform);
  const labelled = firstMatch(composer ?? document, sendButtonSelectors);
  if (labelled) return labelled;
  if (hasTrailingSendControl) return composer && findTrailingSendControl(composer);
  return document.querySelector(sendButtonSelectors[0]);
}

const isDisabled = (button) =>
  button.disabled || button.getAttribute('aria-disabled') === 'true';

const isTextarea = (editor) => editor.tagName === 'TEXTAREA';

function serialize(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.data;
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  if (node.tagName === 'BR') {
    // Editors end a block with a <br> only to give an empty line height; it is not user input.
    const isPlaceholder = !node.nextSibling && BLOCK_TAGS.has(node.parentNode.nodeName);
    return isPlaceholder || node.classList.contains('ProseMirror-trailingBreak') ? '' : '\n';
  }
  let text = '';
  let previousWasBlock = false;
  let hasContent = false;
  for (const child of node.childNodes) {
    const isBlock = BLOCK_TAGS.has(child.nodeName);
    if (hasContent && (isBlock || previousWasBlock)) text += '\n';
    text += serialize(child);
    previousWasBlock = isBlock;
    hasContent = true;
  }
  return text;
}

export function readPrompt(editor) {
  if (isTextarea(editor)) return editor.value;
  return serialize(editor)
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B\uFEFF]/g, '')
    .replace(/\n+$/, '');
}

/** Whitespace-insensitive identity of a prompt; see canonicalizePrompt for the reason. */
export const promptHash = (text) => fingerprintText(canonicalizePrompt(text));

/** Compared without any whitespace, since editors may split or merge lines when inserting. */
function editorContains(editor, text) {
  const squash = (value) => canonicalizePrompt(value).replaceAll(' ', '');
  return squash(readPrompt(editor)) === squash(text);
}

function selectAll(editor) {
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(editor);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** Replaces the whole prompt. Returns whether the editor now holds `text`. */
export function writePrompt(editor, text) {
  editor.focus();
  if (isTextarea(editor)) {
    // React tracks the value through its own setter, so call the native one and then notify it.
    const { set } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    set.call(editor, text);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    return editorContains(editor, text);
  }

  selectAll(editor);
  // Deprecated, but the only API that edits through the browser's own input pipeline, which
  // keeps ProseMirror's document model and the native undo history in step.
  const command = text === '' ? 'delete' : 'insertText';
  if (document.execCommand(command, false, text) && editorContains(editor, text)) return true;

  const paragraphs = text.split('\n').map((line) => {
    const paragraph = document.createElement('p');
    if (line === '') paragraph.append(document.createElement('br'));
    else paragraph.textContent = line;
    return paragraph;
  });
  editor.replaceChildren(...paragraphs);
  editor.dispatchEvent(
    new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }),
  );
  return editorContains(editor, text);
}

/** Remembers the prompts that were replaced, newest last. */
export class UndoStack {
  #entries = [];

  get size() {
    return this.#entries.length;
  }

  get last() {
    return this.#entries.at(-1) ?? null;
  }

  push({ originalText, replacedHash, presetId }) {
    this.#entries.push({ originalText, replacedHash, presetId, timestamp: Date.now() });
    if (this.#entries.length > MAX_UNDO_ENTRIES) this.#entries.shift();
  }

  pop() {
    return this.#entries.pop() ?? null;
  }

  clear() {
    this.#entries = [];
  }
}

/** Plain Enter that is not confirming an IME candidate (229 covers browsers that end early). */
export function isSubmitKey(event) {
  return (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.isComposing &&
    event.keyCode !== 229
  );
}

/** While the site's own suggestion menu is open, Enter picks an item instead of sending. */
const hasOpenMenu = (editor) =>
  editor.getAttribute('aria-expanded') === 'true' || editor.hasAttribute('aria-activedescendant');

/**
 * Intercepts attempts to send the prompt.
 *
 * @param {() => string | null} getPlatform The platform to act on, or null to leave events alone.
 * @param {(editor: HTMLElement) => 'pass' | 'block' | 'resend'} onAttempt Called synchronously.
 *   'resend' means the prompt was rewritten and should be sent once the page has caught up.
 * @param {(sent: boolean) => void} onResend Reports whether the follow-up send was triggered.
 * @returns {() => void} Removes the listeners.
 */
export function installSendInterceptor(getPlatform, onAttempt, onResend) {
  let pending = false;
  let replaying = false;

  const resend = (expectedHash, framesLeft) => {
    requestAnimationFrame(() => {
      const platform = getPlatform();
      const editor = platform && findEditor(platform);
      const button = platform && findSendButton(platform);
      const isIntact = editor !== null && promptHash(readPrompt(editor)) === expectedHash;
      if (isIntact && (!button || isDisabled(button)) && framesLeft > 0) {
        resend(expectedHash, framesLeft - 1);
        return;
      }
      pending = false;
      const canSend = isIntact && button !== null && !isDisabled(button);
      if (canSend) {
        replaying = true;
        try {
          button.click();
        } finally {
          replaying = false;
        }
      }
      onResend(canSend);
    });
  };

  const attempt = (event, editor) => {
    if (replaying) return;
    const decision = pending ? 'block' : onAttempt(editor);
    if (decision === 'pass') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (decision === 'resend') {
      pending = true;
      resend(promptHash(readPrompt(editor)), SEND_RETRY_FRAMES);
    }
  };

  const onKeydown = (event) => {
    const platform = getPlatform();
    if (!platform || !isSubmitKey(event)) return;
    const editor = findEditor(platform);
    if (!editor || !editor.contains(event.target) || hasOpenMenu(editor)) return;
    attempt(event, editor);
  };

  const onClick = (event) => {
    const platform = getPlatform();
    if (!platform || !(event.target instanceof Element)) return;
    const button = event.target.closest(BUTTON_SELECTOR);
    if (!button || isDisabled(button) || button !== findSendButton(platform)) return;
    const editor = findEditor(platform);
    if (editor) attempt(event, editor);
  };

  document.addEventListener('keydown', onKeydown, { capture: true });
  document.addEventListener('click', onClick, { capture: true });
  return () => {
    document.removeEventListener('keydown', onKeydown, { capture: true });
    document.removeEventListener('click', onClick, { capture: true });
  };
}

/**
 * Reports page changes that may have replaced the editor, at most once per interval. Chat
 * sites are single-page apps and rebuild the composer when switching conversations.
 * @returns {() => void} Stops observing.
 */
export function observePage(onChange, intervalMs = 250) {
  let timer = null;
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = null;
      onChange();
    }, intervalMs);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener('resize', schedule);
  window.addEventListener('popstate', schedule);
  return () => {
    clearTimeout(timer);
    observer.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('popstate', schedule);
  };
}
