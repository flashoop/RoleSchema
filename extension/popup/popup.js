import { PLATFORMS } from '../core/constants.js';
import { selectPreset } from '../core/rewriter.js';

const $ = (id) => document.getElementById(id);

let settings = null;
let presets = [];
let shownProblem = ''; // The sync problem on display, so refreshes do not erase other messages.
let refreshTimer = null;

async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error ?? 'No response from the extension');
  return response.data;
}

function showStatus(message, isError = false) {
  $('status').textContent = message;
  $('status').classList.toggle('error', isError);
}

function renderSettings() {
  $('platform').value = settings.activePlatform;
  $('enabled').checked = settings.enabled;
  $('auto').checked = settings.autoReplaceOnSend;
  $('source').textContent = `${settings.repo}@${settings.ref}`;
  $('preset').replaceChildren(
    ...presets.map((preset) => {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = `${preset.title} (${preset.source})`;
      return option;
    }),
  );
  const current = selectPreset(presets, settings.defaultPresetId);
  $('preset').value = current?.id ?? '';
  $('preset-description').textContent = current?.description ?? '';
}

function renderSyncMeta(syncMeta) {
  $('last-checked').textContent = syncMeta.lastCheckedAt
    ? new Date(syncMeta.lastCheckedAt).toLocaleString()
    : 'Never';
  $('count').textContent = `${presets.length} (${syncMeta.remoteCount} from GitHub)`;
  let problem = '';
  if (syncMeta.lastError) problem = `Last sync failed: ${syncMeta.lastError}`;
  else if (syncMeta.warnings.length > 0) problem = `Skipped ${syncMeta.warnings.join('; ')}`;
  if (problem !== shownProblem) showStatus(problem, problem !== '');
  shownProblem = problem;
}

async function refresh() {
  if ($('sync').disabled) return; // sync() refreshes when it finishes.
  try {
    const bootstrap = await send('GET_BOOTSTRAP');
    ({ settings, presets } = bootstrap);
    renderSettings();
    renderSyncMeta(bootstrap.syncMeta);
  } catch (error) {
    showStatus(error.message, true);
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 100);
}

async function save(patch) {
  try {
    settings = await send('UPDATE_SETTINGS', { patch });
    showStatus('Saved');
  } catch (error) {
    showStatus(error.message, true);
  }
  renderSettings();
}

async function sync() {
  $('sync').disabled = true;
  showStatus('Syncing…');
  try {
    const result = await send('SYNC_PRESETS', { force: true });
    presets = result.presets;
    renderSettings();
    shownProblem = null; // Report the outcome even if it is the same as last time.
    renderSyncMeta(result.syncMeta);
    if (shownProblem === '') {
      showStatus(`Synced ${result.syncMeta.remoteCount} presets, ${result.updatedCount} updated`);
    }
  } catch (error) {
    showStatus(error.message, true);
  }
  $('sync').disabled = false;
  scheduleRefresh();
}

$('platform').replaceChildren(
  ...Object.entries(PLATFORMS).map(([id, { label }]) => new Option(label, id)),
);
$('platform').addEventListener('change', (event) => save({ activePlatform: event.target.value }));
$('enabled').addEventListener('change', (event) => save({ enabled: event.target.checked }));
$('auto').addEventListener('change', (event) => save({ autoReplaceOnSend: event.target.checked }));
$('preset').addEventListener('change', (event) => save({ defaultPresetId: event.target.value }));
$('sync').addEventListener('click', sync);
$('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') scheduleRefresh();
});

await refresh();
