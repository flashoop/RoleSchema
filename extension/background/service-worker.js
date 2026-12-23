import { validateIndexJson } from '../core/validator.js';
import { createPresetSync, verifyPreset } from './preset-sync.js';

const SYNC_ALARM = 'rs-preset-sync';
const MIN_ALARM_MINUTES = 5;

async function loadBundled() {
  const readFile = async (name) => {
    const response = await fetch(chrome.runtime.getURL(`bundled-presets/${name}`));
    if (!response.ok) throw new Error(`Missing bundled file ${name}`);
    return response;
  };
  const index = await (await readFile('index.json')).json();
  const { valid, errors } = validateIndexJson(index);
  if (!valid) throw new Error(errors.join('; '));
  return Promise.all(
    index.presets.map(async (entry) =>
      verifyPreset(entry, new Uint8Array(await (await readFile(entry.file)).arrayBuffer())),
    ),
  );
}

const presetSync = createPresetSync({ storage: chrome.storage.local, loadBundled });

/** Keeps the alarm in line with the settings without resetting one that is already correct. */
async function configureAlarm() {
  const { autoSync, syncTtlSeconds } = await presetSync.getSettings();
  if (!autoSync) {
    await chrome.alarms.clear(SYNC_ALARM);
    return;
  }
  const periodInMinutes = Math.max(MIN_ALARM_MINUTES, syncTtlSeconds / 60);
  const existing = await chrome.alarms.get(SYNC_ALARM);
  if (existing?.periodInMinutes !== periodInMinutes) {
    await chrome.alarms.create(SYNC_ALARM, { periodInMinutes });
  }
}

const logFailure = (error) => console.warn('[RoleSchema]', error);

const handlers = {
  async GET_BOOTSTRAP() {
    const bootstrap = await presetSync.getBootstrap();
    // Answer from cache immediately; pages pick up refreshed presets through storage.onChanged.
    if (bootstrap.settings.autoSync) presetSync.ensureFreshPresets().catch(logFailure);
    return bootstrap;
  },
  SYNC_PRESETS: ({ force = false }) => presetSync.ensureFreshPresets({ force: force === true }),
  async UPDATE_SETTINGS({ patch }) {
    const settings = await presetSync.updateSettings(patch);
    await configureAlarm();
    return settings;
  },
  UPSERT_LOCAL_PRESET: ({ preset }) => presetSync.upsertLocalPreset(preset),
  DELETE_LOCAL_PRESET: ({ id }) => presetSync.deleteLocalPreset(id),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (typeof message?.type !== 'string' || !Object.hasOwn(handlers, message.type)) {
    sendResponse({ ok: false, error: 'Unknown message type' });
    return false;
  }
  (async () => handlers[message.type](message))().then(
    (data) => sendResponse({ ok: true, data }),
    (error) => sendResponse({ ok: false, error: error?.message ?? String(error) }),
  );
  return true; // Keep the channel open for the asynchronous response.
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SYNC_ALARM) presetSync.ensureFreshPresets().catch(logFailure);
});

chrome.runtime.onInstalled.addListener(() => {
  presetSync
    .getSettings()
    .then(({ autoSync }) => (autoSync ? presetSync.ensureFreshPresets() : null))
    .catch(logFailure);
});

// Runs on every worker start, which also covers browser startup and lost alarms.
configureAlarm().catch(logFailure);
