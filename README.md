# dsh-browser

Browser automation for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): a Playwright-powered `browser_*` tool family so the agent can drive real web pages — fill forms, click through flows, scrape SPA content, and take screenshots it can then view with the `read_image` tool.

English | [中文](README.zh.md)

## What changed in 0.2.0

- **One page per Session.** Concurrent conversations and subagents no longer navigate out from under each other.
- **Screenshots go through the host filesystem service**, so the workspace-write boundary, the Session's current directory, and remote execution all apply. The PNG's real pixel size is reported, including for full-page captures.
- **Cancellation is honoured.** Stopping a turn aborts the pending navigation, click, or wait instead of leaving the tool running.
- **Config keys are flat** and match the docs; the old `launch: { ... }` shape is still flattened on load.
- **`browser_install` tells the truth**: it probes with a throwaway browser and never closes your open page.
- `headless`, `userDataDir`, new-tab adoption, and a bounded `browser_eval` result.

## Install

```sh
dsh plugin --profile <name> add dsh-browser
```

Or install the package directory from **Plugins → Add plugin**. The plugin needs `playwright-core` (declared) plus a Chromium-based browser. Without configuration it tries the `chromium`, `chrome`, then `msedge` channels, so an installed Edge or Chrome is enough on Windows. Otherwise:

```sh
npx playwright install chromium
```

## Tools

| Tool | Purpose |
|---|---|
| `browser_open` | Open (or reuse) this Session's page, optionally at a URL |
| `browser_navigate` | Navigate and wait for load |
| `browser_click` | Click by CSS selector; a new tab becomes the current page |
| `browser_type` | Fill an input (optionally press Enter) |
| `browser_select` | Select options in a `<select>` |
| `browser_screenshot` | Capture a PNG into the workspace; view it with `read_image` |
| `browser_eval` | Evaluate a JS expression, capped at 100000 characters |
| `browser_get_text` / `browser_get_html` | Read visible text or outer HTML |
| `browser_wait` | Wait for slow pages / lazy content |
| `browser_close` | Close this Session's page |
| `browser_install` | Probe whether a browser launches, and report how to install one |

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `channel` | auto (`chromium` → `chrome` → `msedge`) | Browser channel |
| `executablePath` | — | Absolute path to a browser binary (takes precedence over `channel`) |
| `headless` | `true` | `false` shows a window |
| `userDataDir` | — | Directory that persists cookies and logins |
| `navigationTimeoutMs` | `30000` | Default navigation and action timeout |
| `viewport` | `1280×800` | Page viewport |
| `screenshotDir` | `browser-screenshots` | Screenshot directory under the workspace |

```yaml
# profile cordis.patch.yml
- id: browser
  config:
    channel: msedge
    headless: true
    navigationTimeoutMs: 30000
```

## Notes

- Screenshots default to `<workspace>/browser-screenshots/shot-<timestamp>.png`.
- A `launch: { ... }` block from 0.1.0 is still accepted and flattened.

## License

MIT
