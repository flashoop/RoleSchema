export const DEFAULT_REPO = 'flashoop/RoleSchema';
export const DEFAULT_REF = 'main';
export const DEFAULT_SYNC_TTL_SECONDS = 300;
export const MIN_SYNC_TTL_SECONDS = 60;
export const MAX_SYNC_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_PRESET_BYTES = 128 * 1024;
export const MAX_INDEX_BYTES = 512 * 1024;
export const MAX_TITLE_CHARS = 80;
export const MAX_DESCRIPTION_CHARS = 240;
export const MAX_ROLE_CHARS = 80;
export const RAW_GITHUB_ORIGIN = 'https://raw.githubusercontent.com';
export const VALID_MODES = Object.freeze(['template', 'prepend', 'append', 'replace']);
export const ORIGINAL_TOKEN = '{{original}}';

/** Supported chat sites. Selectors are tried in order; hosts must also be in manifest.json. */
export const PLATFORMS = Object.freeze({
  chatgpt: {
    label: 'ChatGPT',
    hosts: ['chatgpt.com', 'chat.openai.com'],
    editorSelectors: [
      '#prompt-textarea[contenteditable="true"]',
      'div.ProseMirror[contenteditable="true"]',
      'textarea#prompt-textarea',
    ],
    composerSelectors: ['form'],
    sendButtonSelectors: [
      'button[data-testid="send-button"]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
    ],
  },
  gemini: {
    label: 'Gemini',
    hosts: ['gemini.google.com'],
    editorSelectors: [
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea div[contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
    ],
    composerSelectors: ['.input-area-container', 'rich-textarea', 'form'],
    sendButtonSelectors: [
      'button.send-button',
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    hosts: ['chat.deepseek.com'],
    editorSelectors: ['textarea#chat-input', 'textarea[placeholder]', 'textarea'],
    composerSelectors: ['form', '[class*="chat-input"]'],
    sendButtonSelectors: [
      'button[aria-label*="Send" i]',
      'button[aria-label*="发送"]',
      'div[role="button"][aria-label*="Send" i]',
      'div[role="button"][aria-label*="发送"]',
    ],
    // The send control can be an unlabelled div; see findTrailingSendControl.
    hasTrailingSendControl: true,
  },
});
export const VALID_PLATFORMS = Object.freeze(Object.keys(PLATFORMS));

export const FETCH_TIMEOUT_MS = 10_000;
/** After a failed sync, automatic (non-forced) syncs wait this long before retrying. */
export const FAILURE_BACKOFF_MS = 60_000;

export const STORAGE_KEYS = Object.freeze({
  settings: 'rs_settings',
  localPresets: 'rs_local_presets',
  remoteCache: 'rs_remote_cache',
  syncMeta: 'rs_sync_meta',
});

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  activePlatform: 'chatgpt',
  repo: DEFAULT_REPO,
  ref: DEFAULT_REF,
  syncTtlSeconds: DEFAULT_SYNC_TTL_SECONDS,
  autoSync: true,
  autoReplaceOnSend: false,
  defaultPresetId: 'default',
  maxPromptChars: 0,
  toolbarCollapsed: false,
});
