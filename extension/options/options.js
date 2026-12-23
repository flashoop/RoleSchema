import { PLATFORMS, VALID_MODES } from '../core/constants.js';
import { validateLocalPreset } from '../core/validator.js';

const EXPORT_KIND = 'roleschema-local-presets';
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;

const $ = (id) => document.getElementById(id);

let presets = [];
let shownSyncMeta = ''; // Serialized, so refreshes only touch the status when it changed.
let hasUnsavedSettings = false;
let refreshTimer = null;
let editing = null; // The local preset open in the form, or null when creating one.

const localPresets = () => presets.filter((preset) => preset.source === 'local');

async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error ?? 'No response from the extension');
  return response.data;
}

function showStatus(id, message, isError = false) {
  $(id).textContent = message;
  $(id).classList.toggle('error', isError);
}

function createButton(label, accessibleName, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.setAttribute('aria-label', accessibleName);
  button.addEventListener('click', onClick);
  return button;
}

function renderPresets() {
  $('preset-rows').replaceChildren(
    ...presets.map((preset) => {
      const row = document.createElement('tr');
      const cells = [preset.id, preset.source, preset.mode, preset.sha256.slice(0, 8), preset.bytes];
      for (const value of cells) {
        const cell = document.createElement('td');
        cell.textContent = String(value);
        row.append(cell);
      }
      return row;
    }),
  );

  const items = localPresets().map((preset) => {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = `${preset.title} (${preset.id})`;
    item.append(
      name,
      createButton('Edit', `Edit ${preset.title}`, () => openForm(preset)),
      createButton('Delete', `Delete ${preset.title}`, () => deletePreset(preset)),
    );
    return item;
  });
  if (items.length === 0) {
    const empty = document.createElement('li');
    empty.textContent = 'No local presets yet.';
    items.push(empty);
  }
  $('local-list').replaceChildren(...items);
  $('export').disabled = localPresets().length === 0;
}

function renderSettings(settings) {
  $('platform').value = settings.activePlatform;
  if (hasUnsavedSettings) return; // Do not overwrite what the user is typing.
  $('repo').value = settings.repo;
  $('ref').value = settings.ref;
  $('ttl').value = settings.syncTtlSeconds;
  $('max-chars').value = settings.maxPromptChars;
  $('auto-sync').checked = settings.autoSync;
}

function renderSyncMeta(syncMeta, prefix = '') {
  shownSyncMeta = JSON.stringify(syncMeta);
  const checked = syncMeta.lastCheckedAt
    ? `Last checked ${new Date(syncMeta.lastCheckedAt).toLocaleString()}`
    : 'Never synced';
  const source = `${syncMeta.repo}@${syncMeta.ref}`;
  if (syncMeta.lastError) {
    showStatus('sync-status', `Sync of ${source} failed: ${syncMeta.lastError}. ${checked}.`, true);
  } else if (syncMeta.warnings.length > 0) {
    showStatus('sync-status', `${source}: skipped ${syncMeta.warnings.join('; ')}`, true);
  } else {
    showStatus('sync-status', `${prefix}${source}: ${syncMeta.remoteCount} presets. ${checked}.`);
  }
}

async function refresh() {
  if ($('sync').disabled) return; // sync() refreshes when it finishes.
  try {
    const bootstrap = await send('GET_BOOTSTRAP');
    presets = bootstrap.presets;
    renderSettings(bootstrap.settings);
    renderPresets();
    if (JSON.stringify(bootstrap.syncMeta) !== shownSyncMeta) renderSyncMeta(bootstrap.syncMeta);
  } catch (error) {
    showStatus('sync-status', error.message, true);
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 100);
}

async function savePlatform() {
  try {
    await send('UPDATE_SETTINGS', { patch: { activePlatform: $('platform').value } });
    showStatus('platform-status', 'Saved');
  } catch (error) {
    showStatus('platform-status', error.message, true);
  }
}

async function sync() {
  showStatus('sync-status', 'Syncing…');
  $('sync').disabled = true;
  $('save-sync').disabled = true;
  try {
    const result = await send('SYNC_PRESETS', { force: true });
    presets = result.presets;
    renderPresets();
    renderSyncMeta(result.syncMeta, `${result.updatedCount} updated. `);
  } catch (error) {
    showStatus('sync-status', error.message, true);
  }
  $('sync').disabled = false;
  $('save-sync').disabled = false;
  scheduleRefresh();
}

async function saveSettings(event) {
  event.preventDefault();
  try {
    const patch = {
      repo: $('repo').value.trim(),
      ref: $('ref').value.trim(),
      syncTtlSeconds: $('ttl').valueAsNumber,
      maxPromptChars: $('max-chars').valueAsNumber,
      autoSync: $('auto-sync').checked,
    };
    const settings = await send('UPDATE_SETTINGS', { patch });
    hasUnsavedSettings = false;
    renderSettings(settings);
  } catch (error) {
    showStatus('sync-status', error.message, true);
    return;
  }
  await sync();
}

function openForm(preset = null) {
  editing = preset;
  $('preset-form-title').textContent = preset ? `Edit ${preset.title}` : 'New preset';
  $('preset-id').value = preset?.id ?? '';
  $('preset-id').readOnly = preset !== null;
  $('preset-title').value = preset?.title ?? '';
  $('preset-description').value = preset?.description ?? '';
  $('preset-mode').value = preset?.mode ?? 'template';
  $('preset-body').value = preset?.body ?? '';
  $('preset-form').hidden = false;
  $(preset ? 'preset-title' : 'preset-id').focus();
}

function closeForm() {
  editing = null;
  $('preset-form').hidden = true;
}

async function savePreset(event) {
  event.preventDefault();
  const id = $('preset-id').value.trim();
  const overwrites = editing === null && localPresets().some((preset) => preset.id === id);
  if (overwrites && !confirm(`Replace the existing local preset "${id}"?`)) return;
  try {
    presets = await send('UPSERT_LOCAL_PRESET', {
      preset: {
        id,
        title: $('preset-title').value,
        description: $('preset-description').value,
        mode: $('preset-mode').value,
        body: $('preset-body').value,
        // Not editable here, but imported presets can have them.
        role: editing?.role ?? '',
        tags: editing?.tags ?? [],
      },
    });
    closeForm();
    renderPresets();
    showStatus('local-status', `Saved "${id}".`);
  } catch (error) {
    showStatus('local-status', error.message, true);
  }
}

async function deletePreset(preset) {
  if (!confirm(`Delete the local preset "${preset.title}"? This cannot be undone.`)) return;
  try {
    presets = await send('DELETE_LOCAL_PRESET', { id: preset.id });
    if (editing?.id === preset.id) closeForm();
    renderPresets();
    showStatus('local-status', `Deleted "${preset.id}".`);
  } catch (error) {
    showStatus('local-status', error.message, true);
  }
}

function exportPresets() {
  const data = {
    kind: EXPORT_KIND,
    schemaVersion: 1,
    presets: localPresets().map(({ id, title, description, role, mode, tags, body }) => ({
      id, title, description, role, mode, tags, body,
    })),
  };
  const url = URL.createObjectURL(
    new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = 'roleschema-local-presets.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Validates the whole file before anything is saved, so a bad file changes nothing. */
function parseImport(text) {
  const data = JSON.parse(text);
  if (data?.kind !== EXPORT_KIND || data.schemaVersion !== 1 || !Array.isArray(data.presets)) {
    throw new Error('This is not a RoleSchema preset export');
  }
  const seen = new Set();
  return data.presets.map((input, i) => {
    const { valid, errors, preset } = validateLocalPreset(input);
    if (!valid) throw new Error(`Preset ${i + 1}: ${errors.join('; ')}`);
    if (seen.has(preset.id)) throw new Error(`Preset ${i + 1}: duplicate id "${preset.id}"`);
    seen.add(preset.id);
    return preset;
  });
}

async function importPresets() {
  const [file] = $('import-file').files;
  $('import-file').value = ''; // Lets the same file be chosen again.
  if (!file) return;
  let saved = 0;
  try {
    if (file.size > MAX_IMPORT_BYTES) throw new Error('The file is too large');
    const imported = parseImport(await file.text());
    const existing = new Set(localPresets().map((preset) => preset.id));
    const conflicts = imported.filter((preset) => existing.has(preset.id)).map(({ id }) => id);
    if (conflicts.length > 0 && !confirm(`Replace existing local presets: ${conflicts.join(', ')}?`)) {
      return;
    }
    for (const preset of imported) {
      presets = await send('UPSERT_LOCAL_PRESET', { preset });
      saved += 1;
    }
    showStatus('local-status', `Imported ${saved} presets.`);
  } catch (error) {
    showStatus('local-status', `Import failed after ${saved} presets: ${error.message}`, true);
  }
  renderPresets();
}

$('preset-mode').replaceChildren(
  ...VALID_MODES.map((mode) => {
    const option = document.createElement('option');
    option.value = mode;
    option.textContent = mode;
    return option;
  }),
);
$('platform').replaceChildren(
  ...Object.entries(PLATFORMS).map(([id, { label }]) => new Option(label, id)),
);
$('platform').addEventListener('change', savePlatform);
$('settings-form').addEventListener('input', () => {
  hasUnsavedSettings = true;
});
$('settings-form').addEventListener('submit', saveSettings);
$('sync').addEventListener('click', sync);
$('new-preset').addEventListener('click', () => openForm());
$('preset-form').addEventListener('submit', savePreset);
$('cancel-preset').addEventListener('click', closeForm);
$('export').addEventListener('click', exportPresets);
$('import').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', importPresets);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') scheduleRefresh();
});

await refresh();
