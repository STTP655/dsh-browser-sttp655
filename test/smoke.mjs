/**
 * Smoke test for the rewritten dsh-browser plugin, run outside DSH with a fake
 * Context so the tool bodies and the browser manager can be exercised directly.
 *
 * Run: node "K:/DSH studio/plugins/dsh-browser/test/smoke.mjs"
 */
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { pngSize } from '../lib/browser-manager.js'

const tools = new Map()
const ctx = {
  effect(body) { const dispose = body(); return typeof dispose === 'function' ? dispose : () => {} },
  tools: { register(definition) { tools.set(definition.name, definition) } },
  get() { return undefined },
}

const workspace = mkdtempSync(join(tmpdir(), 'dsh-browser-smoke-'))
const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok: ok === true, detail })
  console.log(`${ok === true ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  — ${detail}`}`)
}

const execFor = (cwd) => {
  const controller = new AbortController()
  return { agent: { session: { header: { cwd } } }, signal: controller.signal, controller }
}

const call = (name, args, exec) => tools.get(name).execute(args, exec)

apply(ctx, { channel: 'msedge', headless: true, navigationTimeoutMs: 30_000, screenshotDir: 'shots' })

check('registers the twelve browser tools', tools.size === 12, [...tools.keys()].join(', '))

const html = '<!doctype html><html><head><title>Smoke</title></head><body>'
  + '<h1 id="h">Hello world</h1>'
  + '<button id="b" onclick="document.title = \'Clicked\'">Press</button>'
  + '<div id="tall" style="height:1500px">tall block</div>'
  + '</body></html>'
const url = `data:text/html,${encodeURIComponent(html)}`
const main = execFor(workspace)

try {
  const opened = await call('browser_open', { url }, main)
  check('browser_open returns the page url and title', opened.title === 'Smoke' && opened.url.startsWith('data:'), `${opened.title} | ${opened.url.slice(0, 40)}`)

  const heading = await call('browser_get_text', { selector: '#h' }, main)
  check('browser_get_text reads a selector', heading.found === true && heading.text.trim() === 'Hello world', JSON.stringify(heading))

  const missing = await call('browser_get_text', { selector: '#nope' }, main)
  check('browser_get_text reports a missing selector', missing.found === false && missing.text === '', JSON.stringify(missing))

  const clicked = await call('browser_click', { selector: '#b' }, main)
  check('browser_click reports the page it left current', clicked.title === 'Clicked', clicked.title)

  const evaluated = await call('browser_eval', { expression: 'document.title' }, main)
  check('browser_eval returns a JSON value', evaluated.value === 'Clicked', JSON.stringify(evaluated))

  const awaited = await call('browser_eval', { expression: 'new Promise(r => setTimeout(() => r(1 + 1), 10))' }, main)
  check('browser_eval awaits a promise', awaited.value === 2, JSON.stringify(awaited))

  let threw = ''
  try {
    await call('browser_eval', { expression: 'throw new Error("boom")' }, main)
  } catch (error) {
    threw = String(error?.message)
  }
  check('browser_eval surfaces a page exception', threw.includes('boom'), threw.slice(0, 80))

  const node = await call('browser_eval', { expression: 'document.querySelector("#h")' }, main)
  check('browser_eval degrades a DOM node to a description', typeof node.value === 'string' && node.value.includes('h1'), JSON.stringify(node).slice(0, 90))

  const htmlOut = await call('browser_get_html', { selector: '#h', maxLength: 40 }, main)
  check('browser_get_html truncates to maxLength', htmlOut.truncated === true && htmlOut.html.length === 40, htmlOut.html)

  const shot = await call('browser_screenshot', {}, main)
  const shotExists = existsSync(shot.path)
  const shotSize = shotExists ? statSync(shot.path).size : 0
  const declared = shotExists ? pngSize(readFileSync(shot.path)) : undefined
  check('browser_screenshot writes a png into the workspace', shotExists && shot.path.startsWith(join(workspace, 'shots')), shot.path)
  check('browser_screenshot reports the real pixel size', declared !== undefined && declared.width === shot.width && declared.height === shot.height, `${shot.width}x${shot.height} bytes=${shotSize}`)

  const full = await call('browser_screenshot', { fullPage: true }, main)
  check('full-page screenshot reports the full height', full.height > shot.height, `${shot.height} -> ${full.height}`)

  const waited = await call('browser_wait', { ms: 50 }, main)
  check('browser_wait settles', waited.ok === true)

  const cancelled = execFor(workspace)
  cancelled.controller.abort()
  let abortName = ''
  try {
    await call('browser_wait', { ms: 5000 }, cancelled)
  } catch (error) {
    abortName = error?.name
  }
  check('an aborted call fails as AbortError instead of waiting', abortName === 'AbortError', abortName)

  const probed = await call('browser_install', {}, main)
  check('browser_install probes without closing the open page', probed.available === true && (await call('browser_eval', { expression: '1 + 1' }, main)).value === 2, probed.message)

  const closed = await call('browser_close', {}, main)
  check('browser_close closes the page', closed.ok === true)
} catch (error) {
  check('unexpected failure', false, String(error?.stack ?? error))
} finally {
  for (const dispose of []) dispose()
}

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
