/** Floating toolbar, isolated from the page's CSS in a shadow root. Text is set via textContent. */

const SOURCE_LABELS = { github: '[GitHub]', local: '[Local]', bundled: '[Bundled]' };
const TOAST_MS = 3500;
const EDGE_GAP = 8;
// Limited to the root elements, since content on the page (and our own host) can be themed too.
const DARK_ROOT = 'html.dark, body.dark-theme, body.dark, html[data-theme="dark"], body[data-theme="dark"]';
const LIGHT_ROOT = 'html.light, body.light-theme, body.light, html[data-theme="light"], body[data-theme="light"]';

const STYLES = `
  :host {
    all: initial;
    position: fixed;
    z-index: 2147483000;
    max-width: calc(100vw - 16px);
    --bg: #ffffff; --fg: #1f2330; --muted: #5d6475; --line: #d9dce5;
    --hover: #f0f1f6; --accent: #4f46e5; --on-accent: #ffffff;
  }
  :host([data-theme="dark"]) {
    --bg: #26272c; --fg: #ececf1; --muted: #a9adbb; --line: #44464f;
    --hover: #34363d; --accent: #818cf8; --on-accent: #14151c;
  }
  :host([hidden]) { display: none; }
  * { box-sizing: border-box; }
  .wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
  .bar {
    display: flex; align-items: center; gap: 4px; padding: 4px; max-width: 100%;
    background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 10px;
    box-shadow: 0 2px 10px rgb(0 0 0 / 14%); font: 12px/1.4 system-ui, sans-serif;
  }
  .controls { display: flex; align-items: center; gap: 4px; min-width: 0; }
  .controls[hidden], .toast[hidden] { display: none; }
  button, select {
    font: inherit; color: inherit; background: transparent; height: 26px;
    border: 1px solid transparent; border-radius: 6px; padding: 0 8px; cursor: pointer;
  }
  select { border-color: var(--line); background: var(--bg); width: 190px; min-width: 60px; }
  button { white-space: nowrap; flex: none; }
  button:hover:not(:disabled) { background: var(--hover); }
  button:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
  button:disabled { color: var(--muted); opacity: .55; cursor: default; }
  .primary, .primary:hover:not(:disabled), [aria-pressed="true"], [aria-pressed="true"]:hover:not(:disabled) {
    background: var(--accent); color: var(--on-accent);
  }
  .undo:not(:disabled) { border-color: var(--accent); }
  .toggle { font-weight: 600; }
  .toast {
    max-width: 360px; padding: 6px 10px; border-radius: 8px; background: var(--fg); color: var(--bg);
    font: 12px/1.4 system-ui, sans-serif; overflow-wrap: anywhere;
  }
`;

/** Uses the site's own theme if it declares one, otherwise the system preference. */
function isDarkTheme() {
  if (document.querySelector(DARK_ROOT)) return true;
  if (document.querySelector(LIGHT_ROOT)) return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function createButton(label, title, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.title = title;
  button.addEventListener('click', onClick);
  return button;
}

/**
 * @param {{ onSelect(id: string): void, onReplace(): void, onUndo(): void, onToggleAuto(): void,
 *   onSync(): void, onToggleCollapsed(): void }} actions
 */
export function createToolbar(actions) {
  const host = document.createElement('roleschema-toolbar');
  host.hidden = true;
  const root = host.attachShadow({ mode: 'open' });
  // A constructed stylesheet is not subject to the page's Content Security Policy.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLES);
  root.adoptedStyleSheets = [sheet];

  const toastBox = document.createElement('div');
  toastBox.className = 'toast';
  toastBox.setAttribute('role', 'status');
  toastBox.hidden = true;

  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Role preset');
  select.addEventListener('change', () => actions.onSelect(select.value));

  const replace = createButton('Replace', 'Apply the preset to your prompt (Alt+P)', actions.onReplace);
  replace.className = 'primary';
  const undo = createButton('Undo', 'Restore your original prompt (Alt+Z)', actions.onUndo);
  undo.className = 'undo';
  const auto = createButton('Auto', 'Apply the preset automatically when you send', actions.onToggleAuto);
  const sync = createButton('Sync', 'Fetch the latest presets from GitHub', actions.onSync);
  const toggle = createButton('RS', '', actions.onToggleCollapsed);
  toggle.className = 'toggle';

  const controls = document.createElement('div');
  controls.className = 'controls';
  controls.append(select, replace, undo, auto, sync);
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'RoleSchema');
  bar.append(controls, toggle);
  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  wrap.append(toastBox, bar);
  root.append(wrap);

  // Keep typing in the preset list from reaching the page's own keyboard shortcuts.
  for (const type of ['keydown', 'keypress', 'keyup']) {
    host.addEventListener(type, (event) => event.stopPropagation());
  }

  let toastTimer = null;
  let renderedPresets = null;
  let wantedBottom = EDGE_GAP;

  /** Keeps the toolbar, and a toast above it, inside the viewport when the composer is tall. */
  function placeVertically() {
    const highest = window.innerHeight - host.offsetHeight - EDGE_GAP;
    const bottom = Math.max(EDGE_GAP, Math.min(wantedBottom, highest));
    host.style.setProperty('bottom', `${Math.round(bottom)}px`);
  }

  function renderOptions(presets) {
    if (presets === renderedPresets) return;
    renderedPresets = presets;
    select.replaceChildren(
      ...presets.map((preset) => {
        const option = document.createElement('option');
        option.value = preset.id;
        option.textContent = `${SOURCE_LABELS[preset.source] ?? ''} ${preset.title}`;
        option.title = preset.description;
        return option;
      }),
    );
  }

  return {
    render({ presets, selectedId, canUndo, auto: autoOn, syncing, collapsed }) {
      renderOptions(presets);
      select.value = selectedId ?? '';
      select.title = presets.find((preset) => preset.id === selectedId)?.description ?? '';
      replace.disabled = presets.length === 0;
      undo.disabled = !canUndo;
      auto.setAttribute('aria-pressed', String(autoOn));
      sync.disabled = syncing;
      sync.textContent = syncing ? 'Syncing…' : 'Sync';
      controls.hidden = collapsed;
      toggle.title = collapsed ? 'Show RoleSchema' : 'Hide RoleSchema';
      toggle.setAttribute('aria-label', toggle.title);
      toggle.setAttribute('aria-expanded', String(!collapsed));
    },

    toast(message) {
      toastBox.textContent = message;
      toastBox.hidden = false;
      placeVertically();
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastBox.hidden = true;
        placeVertically();
      }, TOAST_MS);
    },

    /** Docks the toolbar just above the composer, clear of the send button. */
    attach(composer) {
      if (!host.isConnected) document.body.append(host);
      const rect = composer.getBoundingClientRect();
      const right = Math.max(EDGE_GAP, document.documentElement.clientWidth - rect.right);
      host.style.setProperty('right', `${Math.round(right)}px`);
      host.dataset.theme = isDarkTheme() ? 'dark' : 'light';
      host.hidden = false;
      wantedBottom = window.innerHeight - rect.top + EDGE_GAP;
      placeVertically();
    },

    hide() {
      host.hidden = true;
    },

    destroy() {
      clearTimeout(toastTimer);
      host.remove();
    },
  };
}
