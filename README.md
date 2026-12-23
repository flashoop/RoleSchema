# RoleSchema

Define and reuse roles using structured JSON/YAML.

RoleSchema is two things in one repository:

- **A public preset library.** Each role is a Markdown file in [`presets/`](presets/) with YAML frontmatter. A generated [`presets/index.json`](presets/index.json) lists every preset with its SHA-256 hash.
- **A browser extension** for Chrome and Edge that applies those roles to your ChatGPT, Gemini or DeepSeek prompts. The rewriting happens in your browser before you send, and you can undo it.

The extension is plain Manifest V3 and ES modules. It has no dependencies and no build step.

## Install

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome, or `edge://extensions` in Edge.
3. Turn on **Developer mode**.
4. Choose **Load unpacked** and select the `extension/` directory.
5. Open or reload `https://chatgpt.com`. The RoleSchema toolbar appears above the message box. For Gemini or DeepSeek, [choose the platform](#choose-a-platform) first.

After updating the files, reload the extension on the same page, then reload any open chat tabs.

## Choose a platform

RoleSchema is active on one platform at a time. Choose it under **Platform / Model** in the popup or the settings page. Open tabs follow the change without a reload.

| Platform | Site |
|---|---|
| ChatGPT (default) | `chatgpt.com`, `chat.openai.com` |
| Gemini | `gemini.google.com` |
| DeepSeek | `chat.deepseek.com` |

## Use

| Control | Shortcut | What it does |
|---|---|---|
| Preset list | | Chooses the role. Your choice is remembered. |
| **Replace** | `Alt+P` | Rewrites the current prompt with the selected preset. |
| **Undo** | `Alt+Z` | Restores the prompt you typed. |
| **Auto** | | Rewrites the prompt when you send it. Off by default. |
| **Sync** | | Fetches the latest presets from GitHub. |
| **RS** | | Collapses or expands the toolbar. |

To use a different preset for one prompt, start it with the preset ID, then choose Replace or send with Auto on:

```text
/code-review function add(a, b) { return a - b }
```

A prompt that already contains a preset's text is not wrapped again.

In the extension's settings page you can:

- read presets from another public repository, branch, tag or commit
- change how often presets are checked, and turn background checks off
- set a maximum prompt length; a rewrite that would exceed it is skipped, never truncated
- create, edit, import and export private presets that stay in your browser

If the same ID exists in several places, a local preset wins over GitHub, and GitHub wins over the copy bundled with the extension. The bundled copy keeps the extension working offline.

GitHub caches raw files for a few minutes, so a new commit may not appear in the first sync after a push.

## Write a preset

Create `presets/<id>.md`:

```markdown
---
id: sql-tuning
title: SQL Performance Tuner
description: Diagnose slow queries and propose measurable index or query changes
role: Database Performance Engineer
mode: template
tags: [database, sql, performance]
---
You are a Database Performance Engineer. Explain the likely bottleneck, then propose a fix.

<user_query>
{{original}}
</user_query>
```

| Field | Required | Rules |
|---|---|---|
| `id` | yes | Same as the file name without `.md`. Lowercase letters, digits, `-` and `_`, up to 64 characters, starting with a letter or digit. |
| `title` | yes | Up to 80 characters. |
| `description` | yes | Up to 240 characters. |
| `role` | no | Up to 80 characters. |
| `mode` | no | `template` (default), `prepend`, `append` or `replace`. |
| `tags` | no | `[a, b]` or a `- item` list. Each tag is up to 32 characters, in the same style as `id`. |

Modes:

- `template` puts the prompt wherever `{{original}}` appears. Without that marker it behaves like `append`.
- `prepend` puts the preset before the prompt.
- `append` puts the preset after the prompt.
- `replace` sends the preset text and discards the prompt.

Files must be UTF-8 with LF line endings and at most 128 KiB. The frontmatter parser supports single-line values, quoted strings and lists, not the whole of YAML.

## Contribute

You need Node.js 22 or later. There is nothing to install.

1. Fork the repository and create a branch.
2. Add or edit a file in `presets/`.
3. Regenerate the index and the bundled copies, then run the checks:

   ```bash
   npm run presets:index
   npm run presets:check
   npm test
   ```

4. Commit the preset together with the generated files, and open a pull request that says who the preset is for and shows an example prompt.

Do not edit `presets/index.json` or `extension/bundled-presets/` by hand. CI rejects them if they do not match the presets.

To use your own library, keep the same `presets/` layout in any public repository and enter its `owner/repo` in the settings page.

### Layout

```text
presets/                 Preset library and generated index
scripts/                 Index builder and icon generator
extension/core/          Parsing, validation and rewriting, without browser APIs
extension/background/    GitHub sync and message handling
extension/content/       Chat page integration and toolbar
extension/popup/         Toolbar button popup
extension/options/       Settings page
extension/test/          Tests, run with node --test
```

## Privacy and security

- The extension has no telemetry, analytics, accounts or server of its own. It never transmits your prompts. They go to the chat site only when you send them there.
- Its only remote requests are reads of public preset files from `https://raw.githubusercontent.com`. As with any web request, GitHub sees your IP address and which files were requested.
- Settings, cached presets and private presets are kept in the extension's local browser storage. Removing the extension deletes them.
- Downloaded presets are accepted only if they pass the schema, size and UTF-8 checks and match the SHA-256 hash in the index. The hash detects corrupted or inconsistent files. It does not vouch for the author, because the index comes from the same repository, so only sync from repositories you trust. You can pin a commit SHA to prevent changes.
- Permissions: `storage` for settings, `alarms` for background checks, and access to `chatgpt.com`, `chat.openai.com`, `gemini.google.com`, `chat.deepseek.com` and `raw.githubusercontent.com`.

RoleSchema is an independent project and is not affiliated with OpenAI, Google or DeepSeek. The toolbar depends on each site's page structure and may need an update when that changes.

## License

[Apache License 2.0](LICENSE)
