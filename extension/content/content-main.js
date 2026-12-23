import { ORIGINAL_TOKEN, PLATFORMS, STORAGE_KEYS } from '../core/constants.js';
import { isWrappedBy, parseSlashCommand, rewritePrompt, selectPreset } from '../core/rewriter.js';
import {
  UndoStack,
  findComposer,
  findEditor,
  installSendInterceptor,
  observePage,
  promptHash,
  readPrompt,
  writePrompt,
} from './chatgpt-dom.js';
import { createToolbar } from './toolbar.js';

const REFUSALS = {
  exceeds_max_chars: 'the result would exceed your character limit',
  empty_template: 'the preset is empty',
  invalid_mode: 'the preset has an unknown mode',
};

function start() {
  const undoStack = new UndoStack();
  const state = { settings: null, presets: [], syncing: false };
  let lastReplacedHash = null; // The prompt we last wrote; sending it again must not wrap it.
  let bypassHash = null; // A prompt the user restored with Undo, so it is sent as written.
  let currentEditor = null;
  let currentComposer = null;
  let currentPath = location.pathname;
  let reloadTimer = null;
  const cleanups = [];
  // The composer grows as the user types, and the toolbar has to stay above it.
  const resizeObserver = new ResizeObserver(() => render());

  async function send(type, payload = {}) {
    // After an extension update, scripts in already-open tabs lose access to it.
    if (!chrome.runtime?.id) {
      stop();
      throw new Error('RoleSchema was updated; reload this page');
    }
    const response = await chrome.runtime.sendMessage({ type, ...payload });
    if (!response?.ok) throw new Error(response?.error ?? 'No response from the extension');
    return response.data;
  }

  const toolbar = createToolbar({
    onSelect: (id) => saveSettings({ defaultPresetId: id }),
    onReplace: replaceNow,
    onUndo: undoNow,
    onToggleAuto: () => saveSettings({ autoReplaceOnSend: !state.settings.autoReplaceOnSend }),
    onSync: syncNow,
    onToggleCollapsed: () => saveSettings({ toolbarCollapsed: !state.settings.toolbarCollapsed }),
  });

  /** The active platform if this page belongs to it and the extension is on, otherwise null. */
  function currentPlatform() {
    const { enabled, activePlatform } = state.settings ?? {};
    return enabled && PLATFORMS[activePlatform].hosts.includes(location.hostname)
      ? activePlatform
      : null;
  }

  function activeEditor() {
    const platform = currentPlatform();
    return platform && findEditor(platform);
  }

  const selectedPreset = () => selectPreset(state.presets, state.settings.defaultPresetId);

  /** Undo entries belong to one draft; restoring one into another chat would be wrong. */
  function forgetDraft() {
    undoStack.clear();
    lastReplacedHash = null;
    bypassHash = null;
  }

  function render() {
    const editor = activeEditor();
    const composer = editor && findComposer(editor, currentPlatform());
    if (composer !== currentComposer) {
      resizeObserver.disconnect();
      if (composer) resizeObserver.observe(composer);
      currentComposer = composer;
    }
    if (editor !== currentEditor || location.pathname !== currentPath) {
      currentEditor = editor;
      currentPath = location.pathname;
      forgetDraft();
    } else if (editor && readPrompt(editor) === '') {
      forgetDraft(); // The draft was sent or cleared.
    }
    if (!editor) {
      toolbar.hide();
      return;
    }
    toolbar.render({
      presets: state.presets,
      selectedId: selectedPreset()?.id,
      canUndo: undoStack.size > 0,
      auto: state.settings.autoReplaceOnSend,
      syncing: state.syncing,
      collapsed: state.settings.toolbarCollapsed,
    });
    toolbar.attach(composer);
  }

  async function saveSettings(patch) {
    const previous = state.settings;
    state.settings = { ...previous, ...patch };
    render();
    try {
      state.settings = await send('UPDATE_SETTINGS', { patch });
    } catch (error) {
      state.settings = previous;
      toolbar.toast(error.message);
    }
    render();
  }

  /** Works out the replacement without touching the page. */
  function plan(text) {
    const { matchedId, strippedText } = parseSlashCommand(
      text,
      state.presets.map((preset) => preset.id),
    );
    const preset = matchedId
      ? state.presets.find((candidate) => candidate.id === matchedId)
      : selectedPreset();
    if (!preset) return { error: 'No presets are available' };
    if (strippedText.trim() === '' && preset.mode === 'template' && preset.body.includes(ORIGINAL_TOKEN)) {
      return { error: 'Type a prompt first' };
    }
    const result = rewritePrompt({
      original: strippedText,
      templateBody: preset.body,
      mode: preset.mode,
      maxPromptChars: state.settings.maxPromptChars,
    });
    if (!result.replaced) return { error: `Not replaced: ${REFUSALS[result.reason]}` };
    return { preset, text: result.text };
  }

  const isAlreadyReplaced = (text) =>
    promptHash(text) === lastReplacedHash || state.presets.some((preset) => isWrappedBy(text, preset));

  /** Writes the replacement and records how to undo it. Returns whether the write took effect. */
  function apply(editor, originalText, planned) {
    const written = writePrompt(editor, planned.text);
    lastReplacedHash = promptHash(readPrompt(editor));
    bypassHash = null;
    undoStack.push({ originalText, replacedHash: lastReplacedHash, presetId: planned.preset.id });
    render();
    toolbar.toast(
      written
        ? `Replaced with ${planned.preset.id}`
        : 'The editor changed the inserted text; check it before sending',
    );
    return written;
  }

  function replaceNow() {
    const editor = activeEditor();
    if (!editor) return;
    const text = readPrompt(editor);
    if (text.trim() !== '' && isAlreadyReplaced(text)) {
      toolbar.toast('Already replaced; undo first to use another preset');
      return;
    }
    const planned = plan(text);
    if (planned.error) toolbar.toast(planned.error);
    else apply(editor, text, planned);
  }

  function undoNow() {
    const editor = activeEditor();
    if (!editor || undoStack.size === 0) return;
    const { originalText } = undoStack.pop();
    writePrompt(editor, originalText);
    lastReplacedHash = null;
    bypassHash = promptHash(readPrompt(editor));
    render();
    toolbar.toast('Original prompt restored');
  }

  async function syncNow() {
    if (state.syncing) return;
    state.syncing = true;
    render();
    try {
      const { presets, syncMeta, status } = await send('SYNC_PRESETS', { force: true });
      state.presets = presets;
      if (status === 'error') toolbar.toast(`Sync failed: ${syncMeta.lastError}`);
      else if (status === 'partial') toolbar.toast(`Synced with warnings: ${syncMeta.warnings[0]}`);
      else toolbar.toast(`Synced ${syncMeta.remoteCount} presets`);
    } catch (error) {
      toolbar.toast(error.message);
    }
    state.syncing = false;
    render();
  }

  function onSendAttempt(editor) {
    if (!state.settings.autoReplaceOnSend) return 'pass';
    const text = readPrompt(editor);
    if (text.trim() === '' || promptHash(text) === bypassHash || isAlreadyReplaced(text)) {
      return 'pass';
    }
    const planned = plan(text);
    if (planned.error) {
      toolbar.toast(`${planned.error}. Sent unchanged.`);
      return 'pass';
    }
    return apply(editor, text, planned) ? 'resend' : 'block';
  }

  async function reload() {
    try {
      const { settings, presets } = await send('GET_BOOTSTRAP');
      state.settings = settings;
      state.presets = presets;
      render();
    } catch (error) {
      console.warn('[RoleSchema]', error.message);
    }
  }

  function onShortcut(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    // Match the physical key: Option+P types "π" on macOS.
    const action = { KeyP: replaceNow, KeyZ: undoNow }[event.code];
    if (!action || !activeEditor()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    action();
  }

  function onStorageChanged(changes, area) {
    const watched = [STORAGE_KEYS.settings, STORAGE_KEYS.localPresets, STORAGE_KEYS.remoteCache];
    if (area !== 'local' || !watched.some((key) => Object.hasOwn(changes, key))) return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(reload, 100);
  }

  function stop() {
    clearTimeout(reloadTimer);
    for (const cleanup of cleanups.splice(0)) cleanup();
    toolbar.destroy();
  }

  document.addEventListener('keydown', onShortcut, { capture: true });
  chrome.storage.onChanged.addListener(onStorageChanged);
  cleanups.push(
    () => document.removeEventListener('keydown', onShortcut, { capture: true }),
    () => chrome.storage?.onChanged.removeListener(onStorageChanged),
    observePage(render),
    () => resizeObserver.disconnect(),
    installSendInterceptor(currentPlatform, onSendAttempt, (sent) => {
      if (!sent) toolbar.toast('Prompt replaced; press send when ready');
    }),
  );
  reload();
}

if (!globalThis.__roleSchemaStarted) {
  globalThis.__roleSchemaStarted = true;
  start();
}
