/**
 * dsh-browser
 *
 * Browser automation for DeepSeek Harness: a `browser_*` tool family backed by
 * one reusable Playwright Chromium process, with an independent page per
 * Session so concurrent conversations never disturb each other's tab.
 *
 * - `browser_open` / `browser_navigate` — load pages
 * - `browser_click` / `browser_type` / `browser_select` — interact
 * - `browser_get_text` / `browser_get_html` / `browser_eval` — inspect
 * - `browser_screenshot` — capture the page into the workspace (view it with
 *   the `read_image` tool)
 * - `browser_wait` / `browser_close` / `browser_install` — lifecycle
 *
 * Screenshots are written through the host filesystem service when it is
 * available, so the write carries the Session's sandbox policy, working
 * directory, and remote-execution routing instead of poking `node:fs`.
 *
 * @module dsh-browser
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  BrowserManager,
  abortError,
  guard,
  pngSize,
  probeBrowser,
  toJsonSafe,
} from './browser-manager.js'

export const name = 'browser'
export const inject = ['tools']

const DEFAULT_VIEWPORT = { width: 1280, height: 800 }
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000
const DEFAULT_HTML_CHARS = 20_000
const MAX_HTML_CHARS = 200_000
const MAX_EVAL_CHARS = 100_000
const MAX_WAIT_MS = 60_000
/** How long a click waits for the new tab it may have opened. */
const POPUP_GRACE_MS = 400

function text(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** First `limit` characters of a string, for card titles. */
function preview(value) {
  if (typeof value !== 'string') return ''
  return value.length > 80 ? `${value.slice(0, 77)}…` : value
}

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Read the row's config. Flat keys are the documented shape; a nested
 * `launch: { ... }` block is still flattened so a config written against the
 * 0.1.0 README keeps working instead of being silently dropped.
 */
function readConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const legacy = config.launch !== null && typeof config.launch === 'object' ? config.launch : {}
  const pick = (key) => config[key] ?? legacy[key]
  const viewport = pick('viewport')
  const width = positive(viewport?.width) ?? DEFAULT_VIEWPORT.width
  const height = positive(viewport?.height) ?? DEFAULT_VIEWPORT.height
  return {
    executablePath: nonEmpty(pick('executablePath')),
    channel: nonEmpty(pick('channel')),
    headless: pick('headless') !== false,
    userDataDir: nonEmpty(pick('userDataDir')),
    launchTimeoutMs: positive(pick('launchTimeoutMs')),
    navigationTimeoutMs: positive(pick('navigationTimeoutMs')) ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    screenshotDir: nonEmpty(config.screenshotDir) ?? 'browser-screenshots',
    viewport: { width, height },
  }
}

/** The Session's current working directory, which is not `session.header.cwd`. */
function sessionCwd(ctx, exec) {
  const session = exec?.agent?.session
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  if (workingDirectory !== undefined && session !== undefined) {
    try {
      return workingDirectory.get(session)
    } catch {
      // Fall through to the immutable header and then the process default.
    }
  }
  return session?.header?.cwd
}

/** The host filesystem service, when this profile provides one. */
function fsService(ctx) {
  const fs = typeof ctx.get === 'function' ? ctx.get('fs') : undefined
  return fs !== undefined && typeof fs.writeBytes === 'function' ? fs : undefined
}

/**
 * The standing write policy for this call, when the mounted filesystem
 * confines. `ctx.fs.sandboxMode` is the capability fact: it is undefined for an
 * unsandboxed backend, where passing a policy is neither needed nor meaningful.
 */
function writePolicy(ctx, exec) {
  const fs = fsService(ctx)
  if (fs === undefined || fs.sandboxMode === undefined) return undefined
  const service = typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : undefined
  if (service === undefined || typeof service.resolve !== 'function') return undefined
  const session = exec?.agent?.session
  try {
    return service.resolve(session === undefined ? {} : { session })
  } catch {
    // Leave the backend its own default rather than failing the screenshot.
    return undefined
  }
}

/**
 * Write one screenshot inside the Session's workspace. The parent directory is
 * created first because the filesystem services do not create it themselves.
 */
async function writeScreenshot(ctx, exec, target, buffer) {
  const fs = fsService(ctx)
  if (fs !== undefined) {
    const policy = writePolicy(ctx, exec)
    const resolved = await fs.resolve(target, { cwd: sessionCwd(ctx, exec), signal: exec.signal })
    const display = typeof fs.processPath === 'function' ? fs.processPath(resolved) : target
    mkdirSync(dirname(display), { recursive: true })
    try {
      await fs.writeBytes(resolved, new Uint8Array(buffer), undefined, exec.signal, policy)
    } catch (error) {
      if (error?.code === 'FS_SANDBOX_DENIED') {
        throw new Error(
          `the session filesystem denied writing ${display} under ${policy?.mode ?? 'the current'} mode. `
          + 'Screenshots must stay inside the session workspace: omit path, or pass a workspace-relative one.',
        )
      }
      throw error
    }
    return display
  }
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, buffer)
  return target
}

function screenshotTarget(ctx, exec, config, requested) {
  const cwd = sessionCwd(ctx, exec) ?? process.cwd()
  if (requested !== undefined) return isAbsolute(requested) ? requested : resolve(cwd, requested)
  const directory = isAbsolute(config.screenshotDir) ? config.screenshotDir : resolve(cwd, config.screenshotDir)
  return join(directory, `shot-${Date.now()}.png`)
}

/** Wake after `ms`, or as soon as the call is cancelled. */
function sleep(ms, signal) {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal !== undefined && signal.aborted) {
      rejectSleep(abortError())
      return
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      rejectSleep(abortError())
    }
    const timer = setTimeout(() => {
      cleanup()
      resolveSleep()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Evaluate an expression with the DevTools protocol rather than a `Function`
 * constructor inside the page, so strict-CSP pages still evaluate and `await`
 * works. Falls back to the value's description when it cannot cross by value.
 */
async function evaluateInPage(page, expression, signal) {
  const cdp = await guard(signal, page.context().newCDPSession(page))
  try {
    const outcome = await guard(signal, cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }))
    if (outcome.exceptionDetails !== undefined) {
      const thrown = outcome.exceptionDetails.exception?.description ?? outcome.exceptionDetails.text
      throw new Error(`page evaluation threw: ${thrown}`)
    }
    if (outcome.result !== undefined && Object.hasOwn(outcome.result, 'value')) return outcome.result.value
    const described = await guard(signal, cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: false,
    }))
    return described.result?.description ?? null
  } finally {
    await cdp.detach().catch(() => {})
  }
}

/** Keep an evaluation result inside the context budget. */
function boundedEval(value) {
  const safe = toJsonSafe(value)
  let serialized
  try {
    serialized = JSON.stringify(safe)
  } catch {
    return { value: String(safe) }
  }
  if (serialized === undefined) return { value: String(safe) }
  if (serialized.length <= MAX_EVAL_CHARS) return { value: safe }
  return {
    value: serialized.slice(0, MAX_EVAL_CHARS),
    truncated: true,
  }
}

/** A parameter map compiled to the JSON Schema the model receives. */
function params(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

/** Canonical object output plus its model-facing rendering. */
function objectOutput(properties) {
  return {
    schema: { type: 'object', additionalProperties: false, properties },
    render: (args, value) => text(args, value),
  }
}

export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)
  const manager = new BrowserManager(config)

  // Close the browser when the plugin unloads (HMR-safe).
  ctx.effect(() => () => {
    void manager.close()
  }, 'dsh-browser: browser lifecycle')

  /** Run one operation on this call's Session page, queued behind that Session. */
  const onPage = (exec, task) => {
    const state = manager.session(exec?.agent)
    return state.run(() => manager.page(state).then(task), exec?.signal)
  }

  ctx.tools.register({
    name: 'browser_open',
    description: 'Open the browser (or reuse this session\'s page) and optionally navigate to a URL. Every other browser_* tool opens the browser on first use, so this is only needed when you want to start at a URL.',
    parameters: params({
      url: { type: 'string', description: 'URL to navigate to; omit to open a blank page' },
    }),
    output: objectOutput({
      title: { type: 'string' },
      url: { type: 'string' },
      open: { type: 'boolean' },
    }),
    timeoutMs: 120_000,
    presentCall: (args) => ({
      card: 'generic',
      title: nonEmpty(args?.url) === undefined ? 'Open browser' : `Open ${preview(args.url)}`,
      kind: 'fetch',
    }),
    async execute(args, exec) {
      return onPage(exec, async (page) => {
        if (nonEmpty(args.url) !== undefined) await guard(exec.signal, page.goto(args.url))
        return { title: await guard(exec.signal, page.title()), url: page.url(), open: true }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_navigate',
    description: 'Navigate this session\'s page to a URL and wait for the page to load. Returns the new title and URL.',
    parameters: params({
      url: { type: 'string', description: 'URL to navigate to' },
    }, ['url']),
    output: objectOutput({
      title: { type: 'string' },
      url: { type: 'string' },
    }),
    timeoutMs: 120_000,
    presentCall: (args) => ({ card: 'generic', title: `Navigate ${preview(args?.url)}`, kind: 'fetch' }),
    async execute(args, exec) {
      return onPage(exec, async (page) => {
        await guard(exec.signal, page.goto(args.url))
        return { title: await guard(exec.signal, page.title()), url: page.url() }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_click',
    description: 'Click the first element matching a CSS selector. A click that opens a new tab makes that tab this session\'s page, and the returned URL and title describe the page left current.',
    parameters: params({
      selector: { type: 'string', description: 'CSS selector for the element to click' },
    }, ['selector']),
    output: objectOutput({
      url: { type: 'string' },
      title: { type: 'string' },
    }),
    timeoutMs: 120_000,
    presentCall: (args) => ({ card: 'generic', title: `Click ${preview(args?.selector)}`, kind: 'execute' }),
    async execute(args, exec) {
      return onPage(exec, async (page) => {
        // Race the click against a short popup window: without it a link that
        // opens a tab would report the old page and strand the agent there.
        const popup = page.waitForEvent('popup', { timeout: POPUP_GRACE_MS }).catch(() => undefined)
        await guard(exec.signal, page.click(args.selector))
        await popup
        const current = manager.session(exec?.agent).page ?? page
        await guard(exec.signal, current.waitForLoadState('domcontentloaded').catch(() => {}))
        return { url: current.url(), title: await guard(exec.signal, current.title()) }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_type',
    description: 'Fill an input or textarea matching a CSS selector, optionally pressing Enter afterwards to submit.',
    parameters: params({
      selector: { type: 'string', description: 'CSS selector for the input element' },
      text: { type: 'string', description: 'Text to type' },
      submit: { type: 'boolean', description: 'Press Enter after typing (default false)' },
    }, ['selector', 'text']),
    output: objectOutput({
      ok: { type: 'boolean' },
      url: { type: 'string' },
    }),
    timeoutMs: 120_000,
    presentCall: (args) => ({ card: 'generic', title: `Type into ${preview(args?.selector)}`, kind: 'execute' }),
    async execute(args, exec) {
      return onPage(exec, async (page) => {
        await guard(exec.signal, page.fill(args.selector, args.text))
        if (args.submit === true) await guard(exec.signal, page.press(args.selector, 'Enter'))
        return { ok: true, url: page.url() }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_select',
    description: 'Select one or more options of a <select> element by option value.',
    parameters: params({
      selector: { type: 'string', description: 'CSS selector for the select element' },
      values: { type: 'array', items: { type: 'string' }, description: 'Option values to select' },
    }, ['selector', 'values']),
    output: objectOutput({
      ok: { type: 'boolean' },
      selected: { type: 'array', items: { type: 'string' } },
    }),
    timeoutMs: 120_000,
    presentCall: (args) => ({ card: 'generic', title: `Select in ${preview(args?.selector)}`, kind: 'execute' }),
    async execute(args, exec) {
      const values = Array.isArray(args.values) ? args.values : []
      return onPage(exec, async (page) => {
        const selected = await guard(exec.signal, page.selectOption(args.selector, values))
        return { ok: true, selected }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_screenshot',
    description: 'Capture the page as a PNG written inside the workspace. Returns the absolute path, the image pixel size and its byte length; view it with the read_image tool.',
    parameters: params({
      path: { type: 'string', description: 'Output PNG path, absolute or relative to the session workspace; omit for <screenshotDir>/shot-<timestamp>.png' },
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable page instead of the viewport (default false)' },
    }),
    output: objectOutput({
      path: { type: 'string' },
      width: { type: 'number' },
      height: { type: 'number' },
      bytes: { type: 'number' },
    }),
    timeoutMs: 60_000,
    presentCall: (args) => ({
      card: 'generic',
      title: args?.fullPage === true ? 'Screenshot full page' : 'Screenshot viewport',
      kind: 'read',
    }),
    presentResult: (args) => ({
      card: 'generic',
      title: args?.fullPage === true ? 'Full-page screenshot saved' : 'Viewport screenshot saved',
    }),
    async execute(args, exec) {
      return onPage(exec, async (page) => {
        const buffer = await guard(exec.signal, page.screenshot({ fullPage: args.fullPage === true, type: 'png' }))
        const target = screenshotTarget(ctx, exec, config, args.path)
        const written = await writeScreenshot(ctx, exec, target, buffer)
        const size = pngSize(buffer)
        return {
          path: written,
          width: size?.width ?? 0,
          height: size?.height ?? 0,
          bytes: buffer.length,
        }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_eval',
    description: 'Evaluate a JavaScript expression in the page and return its JSON value. Use it for computed values, scraping, or triggering page logic; the result is capped at 100000 characters and reports truncation.',
    parameters: params({
      expression: { type: 'string', description: 'JavaScript expression to evaluate in the page; `await` is supported' },
    }, ['expression']),
    output: objectOutput({
      value: {},
      truncated: { type: 'boolean' },
    }),
    timeoutMs: 60_000,
    presentCall: (args) => ({ card: 'generic', title: `Evaluate ${preview(args?.expression)}`, kind: 'execute' }),
    async execute(args, exec) {
      return onPage(exec, async (page) => {
        const value = await evaluateInPage(page, args.expression, exec.signal)
        return boundedEval(value)
      })
    },
  })

  ctx.tools.register({
    name: 'browser_get_text',
    description: 'Read the visible text of the page, or of the first element matching a CSS selector.',
    parameters: params({
      selector: { type: 'string', description: 'CSS selector; omit for the whole body' },
    }),
    output: objectOutput({
      text: { type: 'string' },
      found: { type: 'boolean' },
    }),
    timeoutMs: 60_000,
    presentCall: (args) => ({
      card: 'generic',
      title: nonEmpty(args?.selector) === undefined ? 'Read page text' : `Read text of ${preview(args.selector)}`,
      kind: 'read',
    }),
    async execute(args, exec) {
      return onPage(exec, async (page) => {
        if (nonEmpty(args.selector) !== undefined) {
          const element = page.locator(args.selector).first()
          if (await guard(exec.signal, element.count()) > 0) {
            return { text: await guard(exec.signal, element.innerText()), found: true }
          }
          return { text: '', found: false }
        }
        const text = await guard(exec.signal, page.locator('body').innerText().catch(() => ''))
        return { text, found: true }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_get_html',
    description: 'Read the outer HTML of the document, or of the first element matching a CSS selector. Prefer a selector and a small maxLength: whole-document HTML is large.',
    parameters: params({
      selector: { type: 'string', description: 'CSS selector; omit for document.documentElement.outerHTML' },
      maxLength: { type: 'number', description: 'Truncate the returned HTML to this many characters (default 20000, at most 200000)' },
    }),
    output: objectOutput({
      html: { type: 'string' },
      truncated: { type: 'boolean' },
    }),
    timeoutMs: 60_000,
    presentCall: (args) => ({
      card: 'generic',
      title: nonEmpty(args?.selector) === undefined ? 'Read document HTML' : `Read HTML of ${preview(args.selector)}`,
      kind: 'read',
    }),
    async execute(args, exec) {
      const max = Math.max(1, Math.min(MAX_HTML_CHARS, positive(args.maxLength) ?? DEFAULT_HTML_CHARS))
      return onPage(exec, async (page) => {
        let html
        if (nonEmpty(args.selector) !== undefined) {
          const element = page.locator(args.selector).first()
          html = await guard(exec.signal, element.count()) > 0
            ? await guard(exec.signal, element.evaluate((node) => node.outerHTML))
            : ''
        } else {
          html = await guard(exec.signal, page.evaluate(() => document.documentElement.outerHTML))
        }
        return { html: html.slice(0, max), truncated: html.length > max }
      })
    },
  })

  ctx.tools.register({
    name: 'browser_wait',
    description: 'Wait before reading a page whose content loads late. Use the smallest delay that works; for anything that must be polled, read the page again instead of waiting longer.',
    parameters: params({
      ms: { type: 'number', description: `Milliseconds to wait (1-${MAX_WAIT_MS})` },
    }, ['ms']),
    output: objectOutput({
      ok: { type: 'boolean' },
    }),
    timeoutMs: 90_000,
    presentCall: (args) => ({ card: 'generic', title: `Wait ${args?.ms ?? 0} ms`, kind: 'other' }),
    async execute(args, exec) {
      const ms = Math.min(MAX_WAIT_MS, Math.max(1, positive(args.ms) ?? 1))
      await sleep(ms, exec.signal)
      return { ok: true }
    },
  })

  ctx.tools.register({
    name: 'browser_close',
    description: 'Close this session\'s page and discard its tab. Other sessions keep their pages; any browser_* tool opens a new page later.',
    parameters: params({}),
    output: objectOutput({
      ok: { type: 'boolean' },
      closed: { type: 'boolean' },
    }),
    presentCall: () => ({ card: 'generic', title: 'Close browser page', kind: 'other' }),
    async execute(_args, exec) {
      const state = manager.session(exec?.agent)
      await state.run(() => manager.closeSession(state), exec?.signal)
      return { ok: true, closed: true }
    },
  })

  ctx.tools.register({
    name: 'browser_install',
    description: 'Check whether a usable Chromium-based browser can actually be launched, and report how to install one when it cannot. It never runs an installer itself and never closes an open page.',
    parameters: params({
      probe: { type: 'boolean', description: 'Launch a throwaway browser to verify (default true)' },
    }),
    output: objectOutput({
      available: { type: 'boolean' },
      message: { type: 'string' },
    }),
    presentCall: () => ({ card: 'generic', title: 'Check browser availability', kind: 'other' }),
    async execute(args) {
      if (args.probe === false) {
        return {
          available: false,
          message: 'Not probed. Run "npx playwright install chromium" to install a browser, or set channel / executablePath in the dsh-browser plugin config.',
        }
      }
      // A separate throwaway browser keeps the probe from disturbing work.
      const outcome = await probeBrowser(config)
      return outcome.available
        ? { available: true, message: 'A Chromium-based browser launches successfully.' }
        : {
            available: false,
            message: `${outcome.message ?? 'Launch failed.'} — install one with "npx playwright install chromium", or set channel (chromium | chrome | msedge) or executablePath in the dsh-browser plugin config.`,
          }
    },
  })
}
