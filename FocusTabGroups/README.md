# Focus Tab Groups

A Chrome (Manifest V3) extension that **automatically highlights and organizes
your active workspace into tab groups to remove visual chaos** — with optional
AI labelling that runs locally in your browser or via a cloud API.

## Features

### Grouping
- **Group every new tab** — the instant a tab opens outside any group, it gets
  its own group. Once it lands on a site, the group is named by category.
- **Auto-group by category** — built-in rules map sites to workspaces
  (ESPN → *Sports*, GitHub → *Dev*, Gmail → *Email*, Amazon → *Shopping*, …).
  Tabs of the same category merge into one group automatically.
- **Focus mode** — collapses every group except the one you're working in.
- **Move active group to the end** — the group you're using jumps to the end of
  the tab strip so your current workspace is always front-and-center.
- Shortcuts: `Ctrl+Shift+O` organize · `Ctrl+Shift+F` toggle focus.

### AI labelling (optional, Options page)
When the built-in rules don't recognize a site, an AI model can name the group.
Two ways to run it:

1. **Local (in-browser)** — runs a small open-source LLM entirely on your
   machine via **WebLLM / WebGPU**. Pick a model (Qwen2.5 3B, Llama 3.2 3B,
   Phi-3.5 Mini, or Qwen2.5 1.5B), click **Load model** — the weights download
   once (1–3 GB) and then everything stays local. Nothing leaves your browser.
2. **Cloud API** — bring your own key for OpenAI, Anthropic (Claude), Groq, or
   any OpenAI-compatible endpoint. Keys are stored locally on the device and
   sent only to the provider you choose.

You can also add **custom rules** (`keyword = Label`) that override everything.

## Install (load unpacked)

1. Open `chrome://extensions` in Chrome 121+ (or Edge/Brave on a recent
   Chromium). WebGPU + hardware acceleration must be enabled for local AI.
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select this `FocusTabGroups` folder.
4. Pin the ◎ icon. Right-click it → **Options** to configure AI and rules.

## How it decides a group name

```
new tab opened ──▶ instant group "New" (grey)
       │
   navigates to a URL
       │
  ┌────▼─────────────────────────────┐
  │ 1. custom rule match?  → Label    │
  │ 2. built-in keyword?   → Category │
  │ 3. AI enabled + unknown? → ask LLM│
  │ 4. otherwise → site name          │
  └────┬─────────────────────────────┘
   merge into existing group with that name, or rename this one
```

Results are cached per-domain so a site is only classified once.

## Files

| File | Purpose |
|------|---------|
| `manifest.json` | MV3 manifest, permissions, CSP, commands |
| `background.js` | Service worker — grouping, focus/ordering, AI dispatch |
| `categorize.js` | Shared rules + helpers (no DOM; used by SW and offscreen) |
| `offscreen.js` / `offscreen.html` | Hosts the local WebGPU LLM |
| `options.html/css/js` | Settings: grouping, AI, custom rules |
| `popup.html/css/js` | Toolbar quick controls |
| `lib/web-llm.js` | Bundled WebLLM (5.8 MB, self-contained) |
| `icons/` | Generated PNG icons |

## Permissions

- `tabs`, `tabGroups` — read tab URLs and create/collapse/reorder groups.
- `storage` — settings + per-domain category cache.
- `offscreen` — run the local AI model off the service worker.
- `host_permissions: <all_urls>` — read the URL/title of tabs to categorize, and
  (only if you enable cloud AI) call your chosen API endpoint.

## Rebuilding the WebLLM bundle

`lib/web-llm.js` is committed so the extension works as-is. To regenerate it:

```bash
mkdir _build && cd _build
npm init -y && npm i @mlc-ai/web-llm@0.2.79 esbuild
npx esbuild node_modules/@mlc-ai/web-llm/lib/index.js \
  --bundle --format=esm --platform=browser --target=es2022 \
  --outfile=../lib/web-llm.js
```

## Note on the Chrome Web Store

The grouping/cloud features are store-ready. The **local** model downloads a
WebAssembly model kernel from the MLC CDN at runtime; Web Store policy on
remotely-hosted code means you'd want to self-host that `.wasm` (or ship local
AI as an optional add-on) before publishing. Everything works today when loaded
unpacked.
