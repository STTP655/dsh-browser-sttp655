/**
 * BrowserManager — one Chromium process for the whole profile, with one
 * independent page per Session.
 *
 * Sharing a single page across Sessions was the 0.1.0 behaviour and it let two
 * conversations (or a session and its subagent) navigate out from under each
 * other. Each Session now owns its page and its own operation queue, so calls
 * from different Sessions run in parallel while calls inside one Session stay
 * ordered.
 */
import { chromium } from 'playwright-core'

/** Channels tried in order when neither `executablePath` nor `channel` is set. */
const CHANNEL_CANDIDATES = ['chromium', 'chrome', 'msedge']

/** An error a caller can recognize as cancellation rather than failure. */
export function abortError() {
  const error = new Error('browser operation cancelled')
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

/**
 * Settle with `promise`, rejecting as soon as `signal` aborts, so a cancelled
 * tool call returns immediately instead of waiting out a slow navigation. Work
 * that already started finishes in the background and its result is discarded.
 * @param signal - the caller's cancellation.
 * @param promise - the browser operation to await.
 */
export function guard(signal, promise) {
  if (signal === undefined || signal === null) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortError())
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/** Read intent width and height from a PNG's IHDR chunk. */
export function pngSize(buffer) {
  if (buffer.length < 24 || buffer[0] !== 0x89 || buffer.toString('ascii', 12, 16) !== 'IHDR') return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** One Session's browsing state: its own page and its own operation queue. */
export class SessionState {
  /** @param {BrowserManager} manager - the browser this Session belongs to. */
  constructor(manager) {
    this.manager = manager
    this.page = undefined
    this.queue = Promise.resolve()
  }

  /**
   * Run one operation after every earlier operation on this Session settles.
   * A failed operation does not block the next one.
   */
  run(task, signal) {
    const start = () => {
      if (signal !== undefined && signal.aborted) throw abortError()
      return task()
    }
    const next = this.queue.then(start, start)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }
}

/** Launch a throwaway browser without touching any Session's open page. */
export async function probeBrowser(config) {
  const probe = new BrowserManager({ ...config, userDataDir: '' })
  try {
    await probe.launch()
    return { available: true }
  } catch (error) {
    return { available: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    await probe.close()
  }
}

export class BrowserManager {
  /** @param config - resolved plugin config. */
  constructor(config) {
    this.config = config
    this.browser = undefined
    this.context = undefined
    this.launching = undefined
    this.pages = new Set()
    this.sessions = new Map()
    this.defaultSession = new SessionState(this)
  }

  /** State for one Agent, or the shared fallback for a call without an Agent. */
  session(agent) {
    if (agent === undefined || agent === null) return this.defaultSession
    let state = this.sessions.get(agent)
    if (state === undefined) {
      state = new SessionState(this)
      this.sessions.set(agent, state)
    }
    return state
  }

  get isOpen() {
    if (this.browser !== undefined) return this.browser.isConnected()
    return this.context !== undefined
  }

  /** Launch once, sharing one in-flight launch between concurrent callers. */
  async launch() {
    if (this.isOpen) return
    if (this.launching === undefined) {
      this.launching = this.launchOnce().finally(() => { this.launching = undefined })
    }
    await this.launching
  }

  async launchOnce() {
    const attempts = []
    if (this.config.executablePath) attempts.push({ executablePath: this.config.executablePath })
    else if (this.config.channel) attempts.push({ channel: this.config.channel })
    else attempts.push(...CHANNEL_CANDIDATES.map((channel) => ({ channel })))
    const base = {
      headless: this.config.headless,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    }
    if (Number.isFinite(this.config.launchTimeoutMs) && this.config.launchTimeoutMs > 0) base.timeout = this.config.launchTimeoutMs
    let lastError
    for (const attempt of attempts) {
      try {
        if (this.config.userDataDir) {
          this.context = await chromium.launchPersistentContext(this.config.userDataDir, {
            ...base,
            ...attempt,
            viewport: this.config.viewport,
          })
          this.browser = this.context.browser() ?? undefined
        } else {
          this.browser = await chromium.launch({ ...base, ...attempt })
          this.context = await this.browser.newContext({ viewport: this.config.viewport })
        }
        this.browser?.on('disconnected', () => this.detach())
        return
      } catch (error) {
        lastError = error
        this.browser = undefined
        this.context = undefined
      }
    }
    const tried = attempts.map((attempt) => attempt.channel ?? attempt.executablePath).join(', ')
    const detail = lastError instanceof Error ? lastError.message : String(lastError)
    throw new Error(
      `could not launch a Chromium-based browser (tried ${tried}): ${detail}. `
      + 'Install one with "npx playwright install chromium", or set channel / executablePath in the plugin config.',
    )
  }

  /** Forget every page after the browser process goes away. */
  detach() {
    this.pages.clear()
    this.browser = undefined
    this.context = undefined
    for (const state of this.sessions.values()) state.page = undefined
    this.defaultSession.page = undefined
  }

  /**
   * This Session's page, created (and recreated after a close) on demand.
   * @param state - the Session whose page is requested.
   */
  async page(state) {
    await this.launch()
    let page = state.page
    if (page !== undefined && !page.isClosed()) return page
    if (this.context === undefined) throw new Error('the browser context is unavailable')
    page = await this.context.newPage()
    this.track(state, page)
    return page
  }

  /** Record one page, apply this Session's timeouts, and adopt its popups. */
  track(state, page) {
    this.pages.add(page)
    const timeout = this.config.navigationTimeoutMs
    if (Number.isFinite(timeout) && timeout > 0) {
      page.setDefaultTimeout(timeout)
      page.setDefaultNavigationTimeout(timeout)
    }
    page.on('close', () => {
      this.pages.delete(page)
      if (state.page === page) state.page = undefined
    })
    // A click that opens a new tab makes that tab this Session's page, so the
    // next tool call lands where the user's page actually went.
    const adopt = (popup) => {
      this.track(state, popup)
      state.page = popup
    }
    page.on('popup', adopt)
    state.page = page
  }

  /** Open pages this Session still owns. */
  openPageCount() {
    let open = 0
    for (const page of this.pages) if (!page.isClosed()) open += 1
    return open
  }

  /**
   * Close one Session's page. The browser process goes away once no page is
   * left, so closing one conversation does not tear down another's.
   */
  async closeSession(state) {
    const page = state.page
    state.page = undefined
    if (page !== undefined && !page.isClosed()) {
      try { await page.close() } catch { /* the page may already be gone */ }
    }
    this.pages.delete(page)
    if (this.openPageCount() === 0) await this.close()
  }

  async close() {
    const browser = this.browser
    const context = this.context
    this.pages.clear()
    this.browser = undefined
    this.context = undefined
    for (const state of this.sessions.values()) state.page = undefined
    this.defaultSession.page = undefined
    try {
      if (browser !== undefined) await browser.close()
      else if (context !== undefined) await context.close()
    } catch { /* the process is already gone */ }
  }
}

/** Best-effort JSON-safe serialization of a page-eval result. */
export function toJsonSafe(value) {
  if (value === undefined) return null
  if (typeof value !== 'object' || value === null) return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return String(value)
  }
}
