/**
 * Automated tests for dsh-afterwork (no live DSH harness required).
 * Runs cross-platform (exercises Windows state machine via `_applyWithOptions`)
 * and covers:
 *   - DSH 0.4.x `webserver/index-inject`, `agents.list()`, `subagents.rootOf()`
 *   - Legacy `tapIndex` & `agents.roots()` fallbacks
 *   - Serialization of scheduling vs cancellation (delayed resolver & in-flight spawn)
 *   - Failed power commands (nonzero exit on schedule / cancel / execute)
 *   - Agent enumeration failures blocking shutdown
 *   - Stray/duplicate idle events without an active batch
 *   - Batch error preservation across mid-batch mode switches
 *   - Strict HTTP method / Origin / JSON body validation
 *   - Disposal draining active cancellation
 *   - UI DOM placement (ignoring unrelated header navs, surviving sidebar replacement),
 *     keyboard navigation, cancel error display, and idempotent teardown / 404 auto-teardown.
 *
 * Run: node tests/smoke-test.js
 */
'use strict'
const assert = require('node:assert')
const { spawnSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const fakeHome = path.join(__dirname, '.tmp-dsh-home')
fs.mkdirSync(fakeHome, { recursive: true })
process.env.DSH_HOME = fakeHome

const plugin = require('../index.js')

assert.strictEqual(plugin.name, 'dsh-afterwork')
assert.deepStrictEqual(plugin.inject, ['agents', 'subprocess', 'webServer'])
assert.strictEqual(typeof plugin.apply, 'function')

const uiSource = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8')
new vm.Script(uiSource, { filename: 'ui.js' })
assert.ok(!uiSource.includes('dsh-sat-pos') && !uiSource.includes('dsh-aw-pos'), 'legacy floating draggable button code should be removed')

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function flushMicrotasks(n = 16) {
  let p = Promise.resolve()
  for (let i = 0; i < n; i++) p = p.then(() => undefined)
  return p
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout after ${ms}ms waiting for ${label}`))
    }, ms)
    Promise.resolve(promise).then(
      (val) => { clearTimeout(timer); resolve(val) },
      (err) => { clearTimeout(timer); reject(err) }
    )
  })
}

function createHarness(opts = {}) {
  const routes = new Map()
  const taps = []
  const listeners = new Map()
  const spawned = []
  const timers = []
  const agentList = opts.agents || []
  const subagentParents = opts.subagentParents || new Map()
  let agentsBehavior = opts.agentsBehavior || 'normal' // 'normal' | 'throw' | 'non-array'

  const ctx = {
    get(name) {
      if (name === 'agents') {
        if (opts.legacyRootsOnly) {
          return {
            roots() {
              if (agentsBehavior === 'throw') throw new Error('registry unavailable')
              if (agentsBehavior === 'non-array') return null
              return agentList
            },
          }
        }
        return {
          list() {
            if (agentsBehavior === 'throw') throw new Error('registry unavailable')
            if (agentsBehavior === 'non-array') return null
            return agentList
          },
        }
      }
      if (name === 'subagents') {
        if (opts.noSubagents) return undefined
        return {
          rootOf(a) {
            let cur = a
            while (subagentParents.has(cur)) cur = subagentParents.get(cur)
            return cur
          },
        }
      }
      if (name === 'subprocess') {
        return {
          resolveExecutable(cmd) {
            if (opts.resolveExecutable) return opts.resolveExecutable(cmd)
            if (opts.failResolve) return Promise.reject(new Error('nope'))
            return Promise.resolve(cmd + '.exe')
          },
          spawn(spec) {
            spawned.push(spec)
            if (opts.spawn) return opts.spawn(spec, spawned.length - 1)
            return { done: Promise.resolve({ exitCode: 0, signal: null }) }
          },
        }
      }
      if (name === 'webServer') {
        return {
          register(route) {
            routes.set(route.path, route)
            return () => routes.delete(route.path)
          },
          tapIndex(fn) {
            taps.push(fn)
            return () => {
              const i = taps.indexOf(fn)
              if (i !== -1) taps.splice(i, 1)
            }
          },
        }
      }
      return undefined
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event).delete(fn)
    },
  }

  // Simulate Cordis 4.x strict inject guard for `@deepseek-ai/cordis-plugin-timer` mixins:
  // reading `ctx.setTimeout` (even `typeof ctx.setTimeout`) throws unless `std:timer` is injected.
  for (const prop of ['setTimeout', 'setInterval', 'timeout', 'interval', 'throttle', 'debounce', 'std:timer']) {
    Object.defineProperty(ctx, prop, {
      enumerable: true,
      get() {
        throw new Error('cannot get property "std:timer" without inject')
      },
    })
  }

  function fakeSetTimeout(fn, ms) {
    const item = { fn, ms, cleared: false }
    timers.push(item)
    return () => { item.cleared = true }
  }

  function apply(rawConfig, runtimeOpts = {}) {
    return plugin._applyWithOptions(ctx, rawConfig, {
      setTimeout: fakeSetTimeout,
      ...runtimeOpts,
    })
  }

  function emit(event, ...args) {
    const set = listeners.get(event)
    if (!set) return
    for (const fn of [...set]) fn(...args)
  }

  async function callRoute(routePath, { method = 'GET', headers = {}, body } = {}) {
    const route = routes.get(routePath)
    assert.ok(route, `route ${routePath} should be registered`)
    const req = new EventEmitter()
    req.method = method
    req.headers = headers
    let status = 0
    let resHeaders = {}
    let chunks = []
    let ended = false
    const res = {
      writeHead(s, h) { status = s; resHeaders = h || {} },
      end(data) {
        if (data !== undefined) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)))
        ended = true
      },
    }
    const pending = Promise.resolve(route.handler(req, res))
    if (body !== undefined) {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
    }
    req.emit('end')
    await pending
    assert.strictEqual(ended, true)
    const text = Buffer.concat(chunks).toString('utf8')
    return { status, headers: resHeaders, text, json: () => JSON.parse(text) }
  }

  function flushNextTimer() {
    const next = timers.find((t) => !t.cleared)
    if (!next) return false
    next.cleared = true
    next.fn()
    return true
  }

  function setAgentsBehavior(mode) { agentsBehavior = mode }

  return { ctx, routes, taps, spawned, timers, emit, callRoute, flushNextTimer, setAgentsBehavior, setTimeout: fakeSetTimeout, apply }
}

// ---------- Lightweight DOM harness to test ui.js directly ----------
function createMockDom(fetchImpl) {
  class ClassList {
    constructor(el) { this.el = el; this.set = new Set() }
    _sync() { this.el._className = [...this.set].join(' ') }
    add(...names) { for (const n of names) if (n) this.set.add(n); this._sync() }
    remove(...names) { for (const n of names) this.set.delete(n); this._sync() }
    contains(n) { return this.set.has(n) }
    toggle(n, force) {
      const next = force === undefined ? !this.set.has(n) : Boolean(force)
      if (next) this.set.add(n); else this.set.delete(n)
      this._sync()
      return next
    }
    setFromString(str) {
      this.set = new Set(String(str || '').split(/\s+/).filter(Boolean))
      this._sync()
    }
  }

  const observers = []
  let activeElement = null

  class Element {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase()
      this.ownerDocument = doc
      this.parentElement = null
      this.parentNode = null
      this.children = []
      this.attrs = new Map()
      this.style = {}
      this.listeners = new Map()
      this._text = ''
      this._className = ''
      this.classList = new ClassList(this)
      this.rect = { left: 10, top: 100, right: 220, bottom: 134, width: 210, height: 34 }
      this.scrolledIntoView = 0
    }
    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === this.ownerDocument.documentElement) return true
        cur = cur.parentNode
      }
      return false
    }
    get className() { return this._className }
    set className(v) { this.classList.setFromString(v) }
    get id() { return this.attrs.get('id') || '' }
    set id(v) { this.attrs.set('id', String(v)) }
    get firstChild() { return this.children[0] || null }
    get nextSibling() {
      if (!this.parentElement) return null
      const idx = this.parentElement.children.indexOf(this)
      return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null
    }
    get nextElementSibling() { return this.nextSibling }
    get textContent() {
      if (this.children.length === 0) return this._text
      return this.children.map((c) => c.textContent).join('')
    }
    set textContent(v) {
      this.children = []
      this._text = String(v)
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null }
    hasAttribute(k) { return this.attrs.has(k) }
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child)
      child.parentElement = this
      child.parentNode = this
      this.children.push(child)
      return child
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child)
      if (child.parentElement) child.parentElement.removeChild(child)
      const idx = this.children.indexOf(ref)
      if (idx === -1) throw new Error('Reference node is not a child')
      child.parentElement = this
      child.parentNode = this
      this.children.splice(idx, 0, child)
      return child
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this)
    }
    removeChild(child) {
      const idx = this.children.indexOf(child)
      if (idx === -1) throw new Error('Node to remove is not a child')
      this.children.splice(idx, 1)
      child.parentElement = null
      child.parentNode = null
      return child
    }
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentNode
      }
      return false
    }
    getBoundingClientRect() { return this.rect }
    focus() { activeElement = this }
    scrollIntoView() { this.scrolledIntoView += 1 }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    }
    removeEventListener(type, fn) {
      if (this.listeners.has(type)) this.listeners.get(type).delete(fn)
    }
    dispatchEvent(ev) {
      const event = Object.assign({
        target: this,
        defaultPrevented: false,
        stopPropagation() {},
        preventDefault() { this.defaultPrevented = true },
      }, ev)
      let cur = this
      while (cur) {
        const set = cur.listeners.get(event.type)
        if (set) for (const fn of [...set]) fn(event)
        cur = cur.parentElement
      }
      const docSet = this.ownerDocument.listeners.get(event.type)
      if (docSet) for (const fn of [...docSet]) fn(event)
    }
    matches(selector) {
      return selector.split(',').some((part) => matchComplex(this, part.trim()))
    }
    closest(selector) {
      let cur = this
      while (cur) {
        if (cur.matches(selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matches(selector)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null
    }
  }

  function matchComplex(el, sel) {
    const parts = sel.split(/\s+/).filter(Boolean)
    if (parts.length === 0) return false
    if (!matchSimple(el, parts[parts.length - 1])) return false
    let cur = el.parentElement
    for (let i = parts.length - 2; i >= 0; i--) {
      let found = false
      while (cur) {
        if (matchSimple(cur, parts[i])) {
          found = true
          cur = cur.parentElement
          break
        }
        cur = cur.parentElement
      }
      if (!found) return false
    }
    return true
  }

  function matchSimple(el, sel) {
    if (!sel) return false
    // Support basic selectors used by ui.js: tag, .cls, [attr], [attr="val"], [attr*="val"], :not(.cls)
    let rest = sel
    const notRe = /:not\(([^)]+)\)/g
    let m
    while ((m = notRe.exec(sel)) !== null) {
      if (matchSimple(el, m[1].trim())) return false
    }
    rest = rest.replace(/:not\([^)]+\)/g, '')

    const attrRe = /\[([a-zA-Z0-9_-]+)(?:(\*?=)["']?([^"'\]]*)["']?)?\]/g
    while ((m = attrRe.exec(rest)) !== null) {
      const [, name, op, val] = m
      const actual = name === 'class' ? el.className : el.getAttribute(name)
      if (actual === null) return false
      if (op === '*=') {
        if (!actual.includes(val)) return false
      } else if (op === '=') {
        if (actual !== val) return false
      }
    }
    rest = rest.replace(attrRe, '')

    const clsRe = /\.([a-zA-Z0-9_-]+)/g
    while ((m = clsRe.exec(rest)) !== null) {
      if (!el.classList.contains(m[1])) return false
    }
    rest = rest.replace(clsRe, '').trim()

    if (rest && rest !== '*') {
      if (el.tagName !== rest.toUpperCase()) return false
    }
    return true
  }

  const doc = {
    readyState: 'complete',
    listeners: new Map(),
    get activeElement() { return activeElement },
    createElement(tag) { return new Element(tag, doc) },
    createElementNS(_ns, tag) { return new Element(tag, doc) },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (this.listeners.has(type)) this.listeners.get(type).delete(fn)
    },
    dispatchEvent(ev) {
      const event = Object.assign({
        target: doc.body,
        defaultPrevented: false,
        stopPropagation() {},
        preventDefault() { this.defaultPrevented = true },
      }, ev)
      const set = this.listeners.get(event.type)
      if (set) for (const fn of [...set]) fn(event)
    },
    getElementById(id) {
      return this.documentElement.querySelector(`[id="${id}"]`)
    },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel) },
    querySelector(sel) { return this.documentElement.querySelector(sel) },
  }
  doc.documentElement = new Element('html', doc)
  doc.head = new Element('head', doc)
  doc.body = new Element('body', doc)
  doc.documentElement.appendChild(doc.head)
  doc.documentElement.appendChild(doc.body)

  const timeouts = new Map()
  const intervals = new Map()
  let nextTimerId = 1
  const winListeners = new Map()

  const win = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    fetch: fetchImpl,
    getComputedStyle() {
      return {
        height: '34px',
        paddingLeft: '10px',
        paddingRight: '10px',
        gap: '8px',
        borderRadius: '8px',
        fontSize: '14px',
        fontWeight: '400',
        lineHeight: '20px',
      }
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++
      timeouts.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timeouts.delete(id) },
    setInterval(fn, ms) {
      const id = nextTimerId++
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) { intervals.delete(id) },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (winListeners.has(type)) winListeners.get(type).delete(fn)
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.active = false; this.target = null; this.opts = null; observers.push(this) }
      observe(target, opts) { this.active = true; this.target = target; this.opts = opts || {} }
      disconnect() { this.active = false; this.target = null }
    },
    AbortController: class {
      constructor() {
        const listeners = []
        this.signal = {
          aborted: false,
          addEventListener(type, fn) { if (type === 'abort') listeners.push(fn) },
        }
        this._listeners = listeners
      }
      abort() {
        if (this.signal.aborted) return
        this.signal.aborted = true
        for (const fn of [...this._listeners]) fn()
      }
    },
  }

  function triggerMutations() {
    for (const o of observers) if (o.active && o.opts && o.opts.childList) o.cb([])
  }
  function triggerAttributeMutations(target) {
    for (const o of observers) {
      if (o.active && o.opts && o.opts.attributes && (!target || o.target === target)) o.cb([])
    }
  }
  function flushTimeouts() {
    const entries = [...timeouts.entries()]
    timeouts.clear()
    for (const [, t] of entries) t.fn()
  }
  function runIntervals() {
    for (const [, iv] of [...intervals.entries()]) iv.fn()
  }

  return {
    window: win,
    document: doc,
    observers,
    timeouts,
    intervals,
    winListeners,
    triggerMutations,
    triggerAttributeMutations,
    flushTimeouts,
    runIntervals,
  }
}

async function runTests() {
  // Upgrade a live, index-injected UI, including a failed load and a late old script.
  {
    const dom = createMockDom(async () => ({ ok: true, status: 200, json: async () => ({ state: 'idle' }) }))
    const { window, document } = dom
    const sandbox = { window, document, fetch: window.fetch, MutationObserver: window.MutationObserver }
    const registrations = []
    window.__ModuleLoader__ = { load(entry) { registrations.push(entry) } }
    const clientPath = require.resolve('dsh-afterwork/client')
    vm.runInNewContext(fs.readFileSync(clientPath, 'utf8'), sandbox, { filename: clientPath })
    assert.strictEqual(registrations.length, 1)
    assert.strictEqual(registrations[0].id, plugin.name)
    const client = registrations[0].factory()
    assert.strictEqual(client.name, plugin.name)
    function execute(script) {
      document.currentScript = script
      vm.runInNewContext(uiSource, sandbox)
      document.currentScript = null
      if (script) script.onload()
    }
    function enable() {
      let dispose
      client.apply({ effect(setup) { dispose = setup() } })
      return dispose
    }
    execute(null)
    const legacy = window.__dshAfterworkTeardown
    const first = enable()
    document.head.querySelector('script').onerror()
    assert.strictEqual(window.__dshAfterworkTeardown, legacy)
    dom.flushTimeouts()
    const retry = document.head.querySelector('script')
    assert.strictEqual(retry.src, '/api/dsh-afterwork/ui.js')
    execute(retry)
    assert.notStrictEqual(window.__dshAfterworkTeardown, legacy)
    assert.strictEqual(dom.intervals.size, 1)
    const second = enable()
    const stale = document.head.querySelector('script')
    second()
    const third = enable()
    execute(document.head.querySelector('script'))
    const latest = window.__dshAfterworkTeardown
    first()
    execute(stale)
    execute(null)
    assert.strictEqual(window.__dshAfterworkTeardown, latest)
    assert.strictEqual(dom.intervals.size, 1)
    third()
    assert.strictEqual(dom.intervals.size, 0)
    assert.strictEqual(window.__dshAfterworkLoaded, false)
    assert.strictEqual(document.head.querySelector('script'), null)
  }

  // 0. Non-win32 platform stays inert
  {
    const h = createHarness()
    const disposer = h.apply({}, { platform: 'linux' })
    assert.strictEqual(disposer, undefined)
    assert.strictEqual(h.routes.size, 0)
  }

  // 1. DSH 0.4.x webserver/index-inject, tapIndex fallback, HTTP & strict validation
  {
    const rootA = { id: 'root-a', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 30, marginSec: 5 }, { platform: 'win32' })
    assert.strictEqual(typeof dispose, 'function')

    const table = []
    h.emit('webserver/index-inject', table)
    h.emit('webserver/index-inject', table)
    assert.strictEqual(table.length, 1)
    assert.deepStrictEqual(table[0], {
      kind: 'script-src',
      placement: 'body',
      src: '/api/dsh-afterwork/ui.js',
    })

    const rawHtml = '<html><body><div id="root"></div></body></html>'
    const tapped = h.taps[0](rawHtml)
    assert.ok(tapped.includes('/api/dsh-afterwork/ui.js'))
    assert.strictEqual(h.taps[0](tapped), tapped)

    // Method & Origin validation
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', { method: 'GET' })).status, 405)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
    })).status, 403)

    // Empty body on /arm keeps legacy default -> shutdown
    const legacyArm = await h.callRoute('/api/dsh-afterwork/arm', {
      method: 'POST',
      headers: { origin: 'dsh-app://app' },
    })
    assert.strictEqual(legacyArm.status, 200)
    assert.strictEqual(legacyArm.json().mode, 'shutdown')

    // Reject empty JSON object, whitespace-only body, misspelled keys, array mode, and 'off' on /arm
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: '   ' })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: {} })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mod: 'restart' } })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: ['restart'] } })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'off' } })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown', extra: 1 } })).status, 400)

    // Reject invalid /config payloads
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/config', { method: 'POST' })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: {} })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { unknown: true } })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { onlyOnSuccess: 'no' } })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { countdownSec: 5 } })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { countdownSec: 12.5 } })).status, 400)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { countdownSec: 45, onlyOnSuccess: false } })).status, 200)

    await dispose()
    assert.strictEqual(h.routes.size, 0)
  }

  // 2. High #1a: Delayed resolver + immediate cancel -> shutdown /s /t NEVER spawns!
  {
    const rootA = { id: 'root-a', status: 'running' }
    const resolveDef = deferred()
    let resolveCalls = 0
    const h = createHarness({
      agents: [rootA],
      resolveExecutable(cmd) {
        resolveCalls += 1
        if (resolveCalls === 1) return resolveDef.promise
        return Promise.resolve(cmd + '.exe')
      },
    })
    const dispose = h.apply({ countdownSec: 60, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })

    // Cancel immediately while resolveExecutable is still pending
    const cancelPromise = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    resolveDef.resolve('shutdown.exe')
    const cancelRes = await cancelPromise
    assert.strictEqual(cancelRes.status, 200)
    assert.strictEqual(cancelRes.json().ok, true)
    assert.strictEqual(cancelRes.json().state, 'idle')
    assert.strictEqual(h.spawned.length, 0, 'cancelled pending schedule must not spawn shutdown /s or /a')

    await dispose()
  }

  // 3. High #1b: In-flight shutdown /s /t + immediate cancel -> strict order: /s /t THEN /a
  {
    const rootA = { id: 'root-a', status: 'running' }
    const scheduleDone = deferred()
    const h = createHarness({
      agents: [rootA],
      spawn(spec, idx) {
        if (idx === 0) return { done: scheduleDone.promise }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 60, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.deepStrictEqual(h.spawned[0].argv, ['shutdown.exe', '/s', '/t', '65'])

    // Request cancel while /s /t is still running
    const cancelPromise = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    // /a MUST NOT have been spawned before /s /t finishes
    assert.strictEqual(h.spawned.length, 1)

    scheduleDone.resolve({ exitCode: 0, signal: null })
    const cancelRes = await cancelPromise
    assert.strictEqual(cancelRes.status, 200)
    assert.strictEqual(cancelRes.json().ok, true)
    assert.strictEqual(h.spawned.length, 2)
    assert.deepStrictEqual(h.spawned[0].argv, ['shutdown.exe', '/s', '/t', '65'])
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])

    await dispose()
  }

  // 4. High #2: Failed schedule resets cleanly & never fires /a; failed /a returns 500 & keeps countdown retryable
  {
    const rootA = { id: 'root-a', status: 'running' }
    let nextExit = 1
    const h = createHarness({
      agents: [rootA],
      spawn() {
        return { done: Promise.resolve({ exitCode: nextExit, signal: null, stderr: 'access denied' }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    let st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.state, 'idle', 'failed schedule must reset out of countdown')
    assert.strictEqual(st.osScheduleState, 'none')
    assert.ok(st.lastError && st.lastError.op === 'schedule')
    // Cancelling now must NOT run shutdown /a (which could abort an unrelated OS shutdown)
    await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(h.spawned.length, 1)

    // Now schedule succeeds, but /a fails first then succeeds on retry
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    nextExit = 0
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().osScheduleState, 'scheduled')

    nextExit = 5 // abort fails!
    const failedCancel = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(failedCancel.status, 500)
    assert.strictEqual(failedCancel.json().ok, false)
    assert.strictEqual(failedCancel.json().state, 'countdown', 'failed abort must preserve countdown for retry')
    assert.strictEqual(failedCancel.json().osScheduleState, 'scheduled')

    nextExit = 0 // retry succeeds!
    const okCancel = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(okCancel.status, 200)
    assert.strictEqual(okCancel.json().ok, true)
    assert.strictEqual(okCancel.json().state, 'idle')
    assert.strictEqual(okCancel.json().armed, false)

    await dispose()
  }

  // 5. High #3 & #4: Agent enumeration failure blocks shutdown; stray idle without active batch never triggers
  {
    const rootA = { id: 'root-a', status: 'idle' }
    const rootB = { id: 'root-b', status: 'running' }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 20 }, { platform: 'win32' })

    // Arm while idle -> stray idle event must NOT trigger shutdown
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0, 'stray idle event without an active batch must not trigger')

    // Start a batch, then force agents.list() to throw during idle -> must block shutdown
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    h.setAgentsBehavior('throw')
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0, 'enumeration failure must block shutdown')
    const stErr = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stErr.agentsAvailable, false)

    // Restore enumeration with rootB still running -> still blocked; then rootB idles -> triggers!
    h.setAgentsBehavior('normal')
    h.ctx.get('agents').list().push(rootB)
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0)

    rootB.status = 'idle'
    h.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)

    // Disposal drains pending cancellation
    await dispose()
    assert.strictEqual(h.spawned.length, 2)
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])
    assert.strictEqual(h.routes.size, 0)
  }

  // 5b. High #1 (re-review): Disposal rejects & preserves /state + /cancel if OS abort fails, then cleans up on retry
  {
    const rootA = { id: 'root-a', status: 'running' }
    let abortExit = 1
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          return { done: Promise.resolve({ exitCode: abortExit, signal: null, stderr: 'abort denied' }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)

    // Disposal fails because `shutdown /a` returns exitCode 1
    await assert.rejects(() => dispose(), /dispose failed/)
    // Non-recovery routes are removed, while /state and /cancel remain available for manual retry!
    assert.strictEqual(h.routes.has('/api/dsh-afterwork/arm'), false)
    assert.strictEqual(h.routes.has('/api/dsh-afterwork/state'), true)
    assert.strictEqual(h.routes.has('/api/dsh-afterwork/cancel'), true)
    const stAfter = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stAfter.osScheduleState, 'scheduled')

    // User retries /cancel -> succeeds -> remaining recovery routes are now cleaned up!
    abortExit = 0
    const retryRes = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(retryRes.status, 200)
    assert.strictEqual(retryRes.json().ok, true)
    assert.strictEqual(h.routes.size, 0, 'recovery routes should be disposed once cancel succeeds')
  }

  // 5c. Medium #2 (re-review): Short task finishing while automatic /a is still in flight triggers replacement countdown
  {
    const rootA = { id: 'root-a', status: 'running' }
    const abortDef = deferred()
    let abortCount = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortCount += 1
          if (abortCount === 1) return { done: abortDef.promise }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    // Task A finishes -> schedules shutdown #1
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.deepStrictEqual(h.spawned[0].argv, ['shutdown.exe', '/s', '/t', '25'])

    // Task B starts -> begins async /a (still pending)
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 2)
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])

    // Task B finishes BEFORE /a resolves!
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 2)

    // Now /a finishes -> replacement countdown MUST start automatically!
    abortDef.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks(24)
    assert.strictEqual(h.spawned.length, 3, 'replacement shutdown must schedule after intervening short task')
    assert.deepStrictEqual(h.spawned[2].argv, ['shutdown.exe', '/s', '/t', '25'])
    const st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.state, 'countdown')

    await dispose()
  }

  // 5d. High #1 (round 3): Overlapping automatic cancellations + manual /cancel or /disarm during deferred /a
  for (const scenario of [
    { name: '1 task + /cancel', runs: 1, action: '/cancel' },
    { name: '1 task + /disarm', runs: 1, action: '/disarm' },
    { name: '2 tasks + /cancel', runs: 2, action: '/cancel' },
    { name: '2 tasks + /disarm', runs: 2, action: '/disarm' },
    { name: '3 tasks + no manual action', runs: 3, action: null },
  ]) {
    const agents = Array.from({ length: Math.max(1, scenario.runs) }, (_, i) => ({
      id: `root-${i}`,
      status: i === 0 ? 'running' : 'idle',
    }))
    const abortDef = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents,
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortCalls += 1
          if (abortCalls === 1) return { done: abortDef.promise }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    agents[0].status = 'idle'
    h.emit('agent/status', { agent: agents[0], status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1, `${scenario.name}: initial shutdown scheduled`)

    // Fire N overlapping running events while /a is deferred
    for (let i = 0; i < scenario.runs; i++) {
      agents[i].status = 'running'
      h.emit('agent/status', { agent: agents[i], status: 'running' })
    }
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 2, `${scenario.name}: /a should be coalesced to a single spawn`)

    // All N tasks finish before /a resolves
    for (let i = 0; i < scenario.runs; i++) {
      agents[i].status = 'idle'
      h.emit('agent/status', { agent: agents[i], status: 'idle' })
    }
    await flushMicrotasks()

    let manualPromise = null
    if (scenario.action) {
      manualPromise = h.callRoute('/api/dsh-afterwork' + scenario.action, { method: 'POST' })
      await flushMicrotasks()
    }

    // Resolve the deferred /a
    abortDef.resolve({ exitCode: 0, signal: null })
    if (manualPromise) {
      const res = await manualPromise
      assert.strictEqual(res.status, 200, `${scenario.name}: manual action should succeed`)
    }
    await flushMicrotasks(24)

    const st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    if (scenario.action) {
      assert.strictEqual(st.mode, 'off', `${scenario.name}: mode must be off`)
      assert.strictEqual(st.state, 'idle', `${scenario.name}: state must be idle`)
      assert.strictEqual(st.osScheduleState, 'none', `${scenario.name}: osScheduleState must be none`)
      assert.strictEqual(h.spawned.length, 2, `${scenario.name}: no replacement shutdown may be scheduled`)
    } else {
      assert.strictEqual(st.mode, 'shutdown', `${scenario.name}: mode stays shutdown`)
      assert.strictEqual(st.state, 'countdown', `${scenario.name}: replacement countdown must be active`)
      assert.strictEqual(st.osScheduleState, 'scheduled', `${scenario.name}: replacement OS shutdown must be scheduled`)
      assert.strictEqual(h.spawned.length, 3, `${scenario.name}: exactly one replacement shutdown`)
    }

    await dispose()
  }

  // 5e. High #1 (round 4): Early /cancel BEFORE final idle, then re-arming restart while idle must NOT fire
  {
    const rootA = { id: 'root-a', status: 'running' }
    const abortDef = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortCalls += 1
          if (abortCalls === 1) return { done: abortDef.promise }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    // 1. Task A finishes -> schedules shutdown
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)

    // 2. Task B starts -> initiates deferred /a
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 2)

    // 3. User clicks /cancel BEFORE Task B finishes
    const cancelPromise = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()

    // 4. Task B finishes BEFORE /a resolves
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // 5. /a resolves -> off / idle / none
    abortDef.resolve({ exitCode: 0, signal: null })
    const cancelRes = await cancelPromise
    assert.strictEqual(cancelRes.status, 200)
    await flushMicrotasks(24)
    let st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.mode, 'off')
    assert.strictEqual(st.state, 'idle')
    assert.strictEqual(st.osScheduleState, 'none')

    // 6. User later arms restart with no new task activity -> MUST remain idle (no stale trigger!)
    const rearmRes = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(rearmRes.status, 200)
    await flushMicrotasks(24)
    st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.mode, 'restart')
    assert.strictEqual(st.state, 'idle')
    assert.strictEqual(st.osScheduleState, 'none')
    assert.strictEqual(h.spawned.length, 2, 're-arming after cancelled batch must not trigger restart')

    await dispose()
  }

  // 6. Medium #5 + subagents + inbox + new-task interrupt keeps mode armed
  {
    const rootA = { id: 'root-a', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const childA = { id: 'child-a', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const subagentParents = new Map([[childA, rootA]])
    const h = createHarness({ agents: [rootA, childA], subagentParents })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })

    // Root errors, then user switches mode from shutdown -> restart mid-batch: error MUST be preserved!
    h.emit('agent/error', { agent: rootA })
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })

    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    childA.status = 'idle'
    h.emit('agent/status', { agent: childA, status: 'idle' })
    await flushMicrotasks()
    let st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.state, 'idle', 'mid-batch mode switch must not erase root error')
    assert.strictEqual(h.spawned.length, 0)
    assert.ok(st.lastSkip && st.lastSkip.reason.includes('重启'))

    // Fresh batch starts -> clears old error; subagent error doesn't poison root; queued inbox delays trigger
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    h.emit('agent/error', { agent: childA })
    rootA.inbox.nextTurn.push({ text: 'queued' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0, 'queued inbox nextTurn must block trigger')

    rootA.inbox.nextTurn.length = 0
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.deepStrictEqual(h.spawned[0].argv, ['shutdown.exe', '/r', '/t', '25'])

    // New task starts during countdown -> runs /a AND keeps mode armed!
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    await flushMicrotasks()
    st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.state, 'idle')
    assert.strictEqual(st.armed, true)
    assert.strictEqual(st.mode, 'restart')
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])

    await dispose()
  }

  // 7. Sleep, Hibernate & Lock modes + resolveExecutable fallback + legacy agents.roots()
  {
    const rootA = { id: 'root-a', status: 'running' }
    const h = createHarness({ agents: [rootA], failResolve: true, legacyRootsOnly: true, noSubagents: true })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32' })

    // Sleep: countdown is cancellable before spawn
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0)
    const cancelSleepRes = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancelSleepRes.status, 200)
    assert.strictEqual(cancelSleepRes.json().ok, true)
    assert.strictEqual(cancelSleepRes.json().mode, 'off')
    assert.strictEqual(h.flushNextTimer(), false, 'cancelled sleep timer must not fire')
    assert.strictEqual(h.spawned.length, 0)

    // Sleep: completes countdown -> spawns PowerShell SetSuspendState(PowerState.Suspend) and resets after wake
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0)
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.strictEqual(h.spawned[0].argv[0], 'powershell')
    assert.deepStrictEqual(h.spawned[0].argv.slice(1, 7), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
    ])
    assert.ok(h.spawned[0].argv[7].includes('SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)'))
    assert.strictEqual(h.flushNextTimer(), true)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().mode, 'off')

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'hibernate' } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown', '/h'])
    assert.strictEqual(h.flushNextTimer(), true)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().mode, 'off')

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned[2].argv[0], 'powershell')
    assert.ok(h.spawned[2].argv.includes('-Command'))
    const lockCmd = h.spawned[2].argv[h.spawned[2].argv.length - 1]
    assert.ok(lockCmd.includes('LockWorkStation()'), 'lock command must call Win32 LockWorkStation()')
    assert.ok(lockCmd.includes('GetLastWin32Error()'), 'lock command must check Win32 error on failure')
    assert.ok(!lockCmd.includes('"'), 'lock command should avoid embedded double quotes')

    await dispose()
  }

  // 7b. Medium #3 (re-review): Cancel & mode switch return 409 once sleep/hibernate/lock has already spawned,
  //     and failed sleep command resets cleanly with lastError
  {
    const rootA = { id: 'root-a', status: 'running' }
    const sleepDone = deferred()
    const h = createHarness({
      agents: [rootA],
      spawn() { return { done: sleepDone.promise } },
    })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.strictEqual(h.spawned[0].argv[0], 'powershell.exe')

    // Once spawned, /cancel and /arm and /disarm MUST reject with 409 instead of claiming success
    const cancelRes = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancelRes.status, 409)
    assert.strictEqual(cancelRes.json().ok, false)
    assert.strictEqual(cancelRes.json().state, 'fired')
    assert.strictEqual(cancelRes.json().localExecState, 'dispatched')

    const switchRes = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    assert.strictEqual(switchRes.status, 409)
    const disarmRes = await h.callRoute('/api/dsh-afterwork/disarm', { method: 'POST' })
    assert.strictEqual(disarmRes.status, 409)

    // If SetSuspendState fails (non-zero exit), state resets to idle and records execute error
    sleepDone.resolve({ exitCode: 1, signal: null, stderr: 'SetSuspendState returned false' })
    await flushMicrotasks()
    const stErr = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stErr.state, 'idle')
    assert.strictEqual(stErr.localExecState, 'none')
    assert.ok(stErr.lastError && stErr.lastError.op === 'execute' && stErr.lastError.message.includes('睡眠'))
    await dispose()
  }

  // 7c. Cancel & mode switch return 409 once hibernate has already spawned
  {
    const rootA = { id: 'root-a', status: 'running' }
    const hibDone = deferred()
    const h = createHarness({
      agents: [rootA],
      spawn() { return { done: hibDone.promise } },
    })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'hibernate' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.deepStrictEqual(h.spawned[0].argv, ['shutdown.exe', '/h'])

    const cancelRes = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancelRes.status, 409)
    assert.strictEqual(cancelRes.json().ok, false)
    assert.strictEqual(cancelRes.json().state, 'fired')
    assert.strictEqual(cancelRes.json().localExecState, 'dispatched')

    const switchRes = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    assert.strictEqual(switchRes.status, 409)
    const disarmRes = await h.callRoute('/api/dsh-afterwork/disarm', { method: 'POST' })
    assert.strictEqual(disarmRes.status, 409)

    hibDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    await dispose()
  }

  // 7d. H1a & H1b: Short task completing during 5s reset window or during failed execution must not ambush next arm
  {
    // H1a: short task starts & finishes during 5s post-sleep reset window -> next arm must stay idle
    const rootA = { id: 'root-a', status: 'running' }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true) // fires sleep
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)

    // Short task starts and finishes while still in 5s fired reset window
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // 5s reset timer fires -> mode off & stale batch cleaned
    assert.strictEqual(h.flushNextTimer(), true)
    let st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.mode, 'off')
    assert.strictEqual(st.state, 'idle')

    // User later arms shutdown while idle -> MUST NOT immediately trigger shutdown!
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    await flushMicrotasks()
    st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.mode, 'shutdown')
    assert.strictEqual(st.state, 'idle', 're-arming after sleep reset window must not trigger immediately')
    assert.strictEqual(h.spawned.length, 1)
    await dispose()

    // H1b: short task completes while sleep command is failing -> switching to lock must not trigger immediately
    const rootB = { id: 'root-b', status: 'running' }
    const failDone = deferred()
    const h2 = createHarness({
      agents: [rootB],
      spawn() { return { done: failDone.promise } },
    })
    const dispose2 = h2.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    assert.strictEqual(h2.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 1)

    // Short task starts and finishes while PowerShell is still pending
    rootB.status = 'running'
    h2.emit('agent/status', { agent: rootB, status: 'running' })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()

    // PowerShell exits with failure
    failDone.resolve({ exitCode: 1, signal: null, stderr: 'SetSuspendState returned false' })
    await flushMicrotasks()

    // Switching to lock while idle must NOT immediately trigger lock countdown!
    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    await flushMicrotasks()
    const st2 = (await h2.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st2.mode, 'lock')
    assert.strictEqual(st2.state, 'idle', 'switching mode after failed sleep must not trigger stale batch')
    assert.strictEqual(h2.spawned.length, 1)
    await dispose2()
  }

  // 7e. H2: Pre-spawn re-check blocks sleep when inbox.nextTurn / nextStep / enumeration error occurs
  {
    // H2a: inbox.nextTurn added during countdown without running event
    const rootA = { id: 'root-a', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().state, 'countdown')

    // Message queued without running event -> countdown expires -> MUST abort spawn & stay armed
    rootA.inbox.nextTurn.push({ text: 'queued turn' })
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0, 'queued inbox.nextTurn must prevent sleep spawn')
    let st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.state, 'idle')
    assert.strictEqual(st.mode, 'sleep')

    // Once queued turn finishes and idle event arrives, sleep countdown starts & executes cleanly
    rootA.inbox.nextTurn.length = 0
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().state, 'countdown')
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    await dispose()

    // H2b: inbox.nextStep added during delayed resolveExecutable('powershell')
    const rootB = { id: 'root-b', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const resolveDef = deferred()
    const h2 = createHarness({
      agents: [rootB],
      resolveExecutable() { return resolveDef.promise },
    })
    const dispose2 = h2.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    assert.strictEqual(h2.flushNextTimer(), true)
    await flushMicrotasks()
    // Queue nextStep before resolveExecutable resolves
    rootB.inbox.nextStep.push({ text: 'queued step' })
    resolveDef.resolve('powershell.exe')
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 0, 'queued inbox.nextStep during resolveExecutable must abort spawn')
    assert.strictEqual((await h2.callRoute('/api/dsh-afterwork/state')).json().state, 'idle')
    await dispose2()

    // H2c: agents.list() fails right before spawn
    const rootC = { id: 'root-c', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const h3 = createHarness({ agents: [rootC] })
    const dispose3 = h3.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h3.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootC.status = 'idle'
    h3.emit('agent/status', { agent: rootC, status: 'idle' })
    h3.setAgentsBehavior('throw')
    assert.strictEqual(h3.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h3.spawned.length, 0, 'agent enumeration error before spawn must abort sleep')
    assert.strictEqual((await h3.callRoute('/api/dsh-afterwork/state')).json().state, 'idle')
    await dispose3()
  }

  // 7f. M1: Delayed sleep wake, abnormal signal exit, hung process watchdog kill, and non-blocking dispose
  {
    // M1a: Delayed sleep completion (simulating wake after sleep) resets cleanly after 5s timer
    const rootA = { id: 'root-a', status: 'running' }
    const wakeDone = deferred()
    const h = createHarness({
      agents: [rootA],
      spawn() { return { done: wakeDone.promise } },
    })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32', localWatchdogTicks: 3 })
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true) // countdown ends -> spawns sleep
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    // System wakes up after 1 catch-up tick (below watchdog threshold) and exits 0
    assert.strictEqual(h.flushNextTimer(), true)
    wakeDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    // Now 5s reset timer runs and resets cleanly
    assert.strictEqual(h.flushNextTimer(), true)
    const stWake = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stWake.mode, 'off')
    assert.strictEqual(stWake.state, 'idle')
    await dispose()

    // M1b: Watchdog terminates hung PowerShell after N awake ticks -> abnormal signal exit unlocks cleanly
    const rootB = { id: 'root-b', status: 'running' }
    const hungDone = deferred()
    let killedCount = 0
    const h2 = createHarness({
      agents: [rootB],
      spawn() {
        return {
          done: hungDone.promise,
          kill() {
            killedCount += 1
            hungDone.resolve({ exitCode: null, signal: 'SIGTERM' })
          },
        }
      },
    })
    const dispose2 = h2.apply({ countdownSec: 15 }, { platform: 'win32', localWatchdogTicks: 2 })
    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    assert.strictEqual(h2.flushNextTimer(), true) // spawn sleep
    await flushMicrotasks()
    assert.strictEqual(killedCount, 0)
    assert.strictEqual(h2.flushNextTimer(), true) // tick 1
    assert.strictEqual(killedCount, 0)
    assert.strictEqual(h2.flushNextTimer(), true) // tick 2 -> triggers kill()
    await flushMicrotasks()
    assert.strictEqual(killedCount, 1)
    const stKilled = (await h2.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stKilled.state, 'idle')
    assert.strictEqual(stKilled.localExecState, 'none')
    assert.ok(stKilled.lastError && stKilled.lastError.op === 'execute' && stKilled.lastError.message.includes('SIGTERM'))
    await dispose2()

    // M1c: dispose() while PowerShell is stuck never deadlocks; attempts kill() after grace wait and cleans routes
    const rootC = { id: 'root-c', status: 'running' }
    const stuckDone = deferred()
    let disposeKilled = 0
    const h3 = createHarness({
      agents: [rootC],
      spawn() {
        return {
          done: stuckDone.promise,
          kill() { disposeKilled += 1 },
        }
      },
    })
    const dispose3 = h3.apply({ countdownSec: 15 }, {
      platform: 'win32',
      disposeLocalWaitMs: 50,
      localWatchdogTicks: 10,
    })
    await h3.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootC.status = 'idle'
    h3.emit('agent/status', { agent: rootC, status: 'idle' })
    assert.strictEqual(h3.flushNextTimer(), true) // spawn sleep
    await flushMicrotasks()
    const disposePromise = dispose3()
    await flushMicrotasks()
    assert.strictEqual(h3.flushNextTimer(), true) // flush disposeLocalWaitMs timer
    await disposePromise
    assert.strictEqual(disposeKilled, 1, 'dispose should attempt to terminate hung local process')
    assert.strictEqual(h3.routes.size, 0, 'dispose should clean up all routes')
  }

  // 7g. Round-2 H1: Enumeration failures during pre-spawn check or 5s reset window must not leave stale batchActive
  {
    // Repro A: agents.list() throws right before sleep spawn -> recovers -> switch to shutdown -> stray idle must NOT trigger!
    const rootA = { id: 'root-a', status: 'running' }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    h.setAgentsBehavior('throw')
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0)

    h.setAgentsBehavior('normal')
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    h.emit('agent/status', { agent: rootA, status: 'idle' }) // duplicate idle while idle
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0, 'stray idle after enumeration recovery + mode switch must not trigger shutdown')
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().state, 'idle')
    await dispose()

    // Repro B: sleep succeeds -> short task finishes during 5s reset window -> agents.list() throws during reset timer
    //          -> recovers -> user arms shutdown -> duplicate idle must NOT trigger shutdown!
    const rootB = { id: 'root-b', status: 'running' }
    const h2 = createHarness({ agents: [rootB] })
    const dispose2 = h2.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    assert.strictEqual(h2.flushNextTimer(), true) // fires sleep
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 1)

    rootB.status = 'running'
    h2.emit('agent/status', { agent: rootB, status: 'running' })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()

    h2.setAgentsBehavior('throw')
    assert.strictEqual(h2.flushNextTimer(), true) // 5s reset timer calls syncBatchAfterDisarm() during enum failure
    h2.setAgentsBehavior('normal')

    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 1, 'stray idle after reset-window enum failure must not trigger shutdown')
    assert.strictEqual((await h2.callRoute('/api/dsh-afterwork/state')).json().state, 'idle')
    await dispose2()
  }

  // 7h. Round-2 M1: Permanently pending resolveExecutable('powershell') must NOT block /cancel, /disarm, /arm, or dispose()
  for (const op of ['cancel', 'disarm', 'switch', 'dispose']) {
    const rootA = { id: 'root-a', status: 'running' }
    const neverResolve = deferred()
    const h = createHarness({
      agents: [rootA],
      resolveExecutable() { return neverResolve.promise },
    })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true) // countdown ends -> awaits neverResolve
    await flushMicrotasks()

    if (op === 'cancel') {
      const res = await withTimeout(h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' }), 2000, 'cancel with stuck resolver')
      assert.strictEqual(res.status, 200)
      assert.strictEqual(res.json().mode, 'off')
      assert.strictEqual(res.json().state, 'idle')
      await withTimeout(dispose(), 2000, 'dispose after cancel')
    } else if (op === 'disarm') {
      const res = await withTimeout(h.callRoute('/api/dsh-afterwork/disarm', { method: 'POST' }), 2000, 'disarm with stuck resolver')
      assert.strictEqual(res.status, 200)
      assert.strictEqual(res.json().mode, 'off')
      assert.strictEqual(res.json().state, 'idle')
      await withTimeout(dispose(), 2000, 'dispose after disarm')
    } else if (op === 'switch') {
      const res = await withTimeout(h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } }), 2000, 'switch with stuck resolver')
      assert.strictEqual(res.status, 200)
      assert.strictEqual(res.json().mode, 'lock')
      assert.strictEqual(res.json().state, 'idle')
      await withTimeout(dispose(), 2000, 'dispose after switch')
    } else {
      await withTimeout(dispose(), 2000, 'dispose with stuck resolver')
      assert.strictEqual(h.routes.size, 0, 'dispose must remove all routes even with stuck resolver')
    }

    // Even if the stuck resolver resolves or rejects much later, nothing spawns and no unhandledRejection occurs
    neverResolve.resolve('powershell.exe')
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0, `${op}: late resolve must never spawn`)
  }

  // 7i. Round-2 M2: Watchdog handles kill() returning false, rejected Promise (no unhandledRejection), and unresponsive kill
  {
    const unhandled = []
    const onUnhandled = (err) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      for (const variant of ['return_false', 'reject_promise', 'no_exit', 'kill_pending', 'done_before_kill']) {
        const rootA = { id: 'root-a', status: 'running' }
        const stuckDone = deferred()
        const killDef = deferred()
        let killCalls = 0
        const h = createHarness({
          agents: [rootA],
          spawn() {
            return {
              done: stuckDone.promise,
              kill() {
                killCalls += 1
                if (variant === 'return_false') return false
                if (variant === 'reject_promise') return Promise.reject(new Error('kill rejected'))
                if (variant === 'kill_pending' || variant === 'done_before_kill') return killDef.promise
                return true // no_exit: claims ok, but done never resolves
              },
            }
          },
        })
        const dispose = h.apply({ countdownSec: 15 }, {
          platform: 'win32',
          localWatchdogTicks: 1,
          localKillConfirmMs: 50,
          disposeLocalWaitMs: 50,
        })
        await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
        rootA.status = 'idle'
        h.emit('agent/status', { agent: rootA, status: 'idle' })
        assert.strictEqual(h.flushNextTimer(), true) // spawn sleep
        await flushMicrotasks()
        assert.strictEqual(h.flushNextTimer(), true) // watchdog tick 1 -> attempts kill
        await flushMicrotasks()

        if (variant === 'done_before_kill') {
          // Process exits while kill()'s own Promise is still pending -> must settle cleanly without hanging
          stuckDone.resolve({ exitCode: 0, signal: null })
          await flushMicrotasks()
          assert.strictEqual(killCalls, 1)
          await withTimeout(dispose(), 2000, 'dispose after done_before_kill')
          assert.strictEqual(h.routes.size, 0)
          continue
        }

        if (variant === 'no_exit' || variant === 'kill_pending') {
          assert.strictEqual(h.flushNextTimer(), true) // kill confirm / kill timeout
          await flushMicrotasks()
        }

        const st = (await h.callRoute('/api/dsh-afterwork/state')).json()
        assert.strictEqual(st.state, 'fired', `${variant}: must preserve fired state until exit confirmed`)
        assert.ok(st.lastError && st.lastError.op === 'execute', `${variant}: must surface execute error to UI`)
        const sw = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
        assert.strictEqual(sw.status, 409, `${variant}: must keep 409 guard until process exits`)

        const dp = dispose()
        await flushMicrotasks()
        assert.strictEqual(h.flushNextTimer(), true) // disposeLocalWaitMs
        if (variant === 'kill_pending') {
          await flushMicrotasks()
          assert.strictEqual(h.flushNextTimer(), true) // bounded terminate wait inside dispose
          assert.strictEqual(killCalls, 1, 'dispose must reuse in-flight termination without calling kill() twice')
        }
        await withTimeout(dp, 2000, `dispose (${variant})`)
        assert.strictEqual(h.routes.size, 0)
      }
      await flushMicrotasks()
      assert.strictEqual(unhandled.length, 0, `expected zero unhandledRejections, got: ${unhandled}`)
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  }

  // 7j. Round-2 M3: Late root agent/error during countdown with onlyOnSuccess=true cancels & skips execution
  {
    // Local sleep countdown cancelled by late root error
    const rootA = { id: 'root-a', status: 'running' }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 15, onlyOnSuccess: true }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().state, 'countdown')

    // Late root error arrives during countdown
    h.emit('agent/error', { agent: rootA })
    await flushMicrotasks()
    const st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.state, 'idle', 'late root error must cancel sleep countdown')
    assert.strictEqual(st.mode, 'sleep', 'mode must stay armed after skip')
    assert.ok(st.lastSkip && st.lastSkip.reason.includes('睡眠'))
    assert.strictEqual(h.flushNextTimer(), false, 'cancelled sleep timer must not fire')
    assert.strictEqual(h.spawned.length, 0)
    await dispose()

    // OS-scheduled shutdown countdown cancelled via shutdown /a by late root error
    const rootB = { id: 'root-b', status: 'running' }
    const h2 = createHarness({ agents: [rootB] })
    const dispose2 = h2.apply({ countdownSec: 15, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })

    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 1)
    assert.deepStrictEqual(h2.spawned[0].argv, ['shutdown.exe', '/s', '/t', '20'])

    h2.emit('agent/error', { agent: rootB })
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 2)
    assert.deepStrictEqual(h2.spawned[1].argv, ['shutdown.exe', '/a'])
    const st2 = (await h2.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st2.state, 'idle')
    assert.strictEqual(st2.mode, 'shutdown')
    assert.ok(st2.lastSkip && st2.lastSkip.reason.includes('关机'))
    await dispose2()

    // Round-3 H1: Late root error during shutdown when `shutdown /a` FAILS (or is still pending)
    //             MUST NOT falsely set lastSkip ("已跳过自动关机")!
    const rootC = { id: 'root-c', status: 'running' }
    const abortDef = deferred()
    let abortAttempt = 0
    const h3 = createHarness({
      agents: [rootC],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortAttempt += 1
          if (abortAttempt === 1) return { done: abortDef.promise }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose3 = h3.apply({ countdownSec: 15, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })
    await h3.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootC.status = 'idle'
    h3.emit('agent/status', { agent: rootC, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h3.spawned.length, 1)

    // Late root error -> /a is pending -> lastSkip must still be null!
    h3.emit('agent/error', { agent: rootC })
    await flushMicrotasks()
    let st3 = (await h3.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st3.lastSkip, null, 'must not claim shutdown skipped while /a is still pending')

    // /a fails with exitCode 1 -> lastSkip MUST remain null, osScheduleState stays scheduled, lastError.op === 'cancel'!
    abortDef.resolve({ exitCode: 1, signal: null, stderr: 'access denied' })
    await flushMicrotasks()
    st3 = (await h3.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st3.lastSkip, null, 'must not claim shutdown skipped when /a fails')
    assert.strictEqual(st3.state, 'countdown')
    assert.strictEqual(st3.osScheduleState, 'scheduled')
    assert.ok(st3.lastError && st3.lastError.op === 'cancel')
    await withTimeout(dispose3(), 2000, 'dispose3 after failed /a')

    // Round-3 M2 & Round-4 H1: `shutdown /a` reuses the exact executable from the active schedule
    // without re-resolving (prevents stale historical cache reuse AND avoids resolver delay with marginSec=0)
    // Case A: Consecutive schedules with different executables (1st resolved -> previous/shutdown.exe,
    //         2nd falls back to bare 'shutdown' while previous/shutdown.exe is now invalid!)
    const rootD = { id: 'root-d', status: 'running' }
    let resolveCountD = 0
    let firstPathInvalid = false
    const h4 = createHarness({
      agents: [rootD],
      resolveExecutable() {
        resolveCountD += 1
        if (resolveCountD === 1) return Promise.resolve('previous/shutdown.exe')
        return Promise.reject(new Error('resolver failed on 2nd schedule'))
      },
      spawn(spec) {
        if (firstPathInvalid && spec.argv[0] === 'previous/shutdown.exe') {
          return { done: Promise.resolve({ exitCode: 1, signal: null, stderr: 'stale executable path' }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose4 = h4.apply({ countdownSec: 15, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })
    await h4.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootD.status = 'idle'
    h4.emit('agent/status', { agent: rootD, status: 'idle' })
    await flushMicrotasks()
    assert.deepStrictEqual(h4.spawned[0].argv, ['previous/shutdown.exe', '/s', '/t', '20'])
    const cancel1 = await h4.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancel1.status, 200)
    assert.deepStrictEqual(h4.spawned[1].argv, ['previous/shutdown.exe', '/a'])

    // Now previous/shutdown.exe becomes invalid; 2nd schedule falls back to bare 'shutdown'
    firstPathInvalid = true
    await h4.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootD.status = 'running'
    h4.emit('agent/status', { agent: rootD, status: 'running' })
    rootD.status = 'idle'
    h4.emit('agent/status', { agent: rootD, status: 'idle' })
    await flushMicrotasks()
    assert.deepStrictEqual(h4.spawned[2].argv, ['shutdown', '/s', '/t', '20'])
    const cancel2 = await withTimeout(h4.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' }), 2000, 'cancel2 with bare fallback')
    assert.strictEqual(cancel2.status, 200, 'cancel2 must reuse bare shutdown from current schedule, not stale previous/shutdown.exe')
    assert.deepStrictEqual(h4.spawned[3].argv, ['shutdown', '/a'])
    await withTimeout(dispose4(), 2000, 'dispose4')
    assert.strictEqual(h4.routes.size, 0)

    // Case B: marginSec=0, 1st resolve failed (bare 'shutdown' succeeded), 2nd resolve would hang forever
    //         -> cancel must dispatch bare 'shutdown /a' IMMEDIATELY without waiting on any resolver timer!
    const rootE = { id: 'root-e', status: 'running' }
    let resolveCountE = 0
    const h5 = createHarness({
      agents: [rootE],
      resolveExecutable() {
        resolveCountE += 1
        if (resolveCountE === 1) return Promise.reject(new Error('first resolve failed'))
        return deferred().promise // would hang forever if /a re-invoked resolveExecutable!
      },
    })
    const dispose5 = h5.apply({ countdownSec: 10, marginSec: 0, onlyOnSuccess: true }, { platform: 'win32' })
    await h5.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootE.status = 'idle'
    h5.emit('agent/status', { agent: rootE, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h5.spawned.length, 1)
    assert.deepStrictEqual(h5.spawned[0].argv, ['shutdown', '/s', '/t', '10'])

    // Cancel immediately (no timer flush needed!) -> must NOT call resolveExecutable again!
    const cancelImmediate = await withTimeout(h5.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' }), 2000, 'immediate cancel with marginSec=0')
    assert.strictEqual(cancelImmediate.status, 200)
    assert.strictEqual(resolveCountE, 1, 'cancel must not re-invoke resolveExecutable when schedule executable is recorded')
    assert.strictEqual(h5.spawned.length, 2)
    assert.deepStrictEqual(h5.spawned[1].argv, ['shutdown', '/a'])
    await withTimeout(dispose5(), 2000, 'dispose5')
    assert.strictEqual(h5.routes.size, 0)
  }

  // 7g. Cordis strict `ctx` (uninjected `std:timer` throws) & native setTimeout/clearTimeout regression
  {
    const rootA = { id: 'r-strict-1', status: 'running' }
    const h = createHarness({ agents: [rootA] })
    // Confirm the test harness itself reproduces Cordis 4.x's exact failure mode
    assert.throws(() => typeof h.ctx.setTimeout, /cannot get property "std:timer" without inject/)

    // Production default path (no runtimeOpts.setTimeout): must schedule real native timer without touching ctx.setTimeout
    const disposeNative = plugin._applyWithOptions(h.ctx, { countdownSec: 10 }, { platform: 'win32' })
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    const stNative = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stNative.state, 'countdown')
    assert.strictEqual(stNative.countdownMode, 'lock')
    // Cancelling must clear the native 10s timer cleanly
    const cancelNative = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancelNative.status, 200)
    assert.strictEqual(cancelNative.json().state, 'idle')
    // Re-arming and disposing directly without manual cancel must also clear the native 10s timer cleanly
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().state, 'countdown')
    await disposeNative()

    // Real Node timer handle path (non-function handle cleared via clearTimeout) + full lock execution & 5s reset
    const rootB = { id: 'r-strict-2', status: 'running' }
    const h2 = createHarness({ agents: [rootB] })
    let nativeScheduled = 0
    let nativeCleared = 0
    const disposeRealHandle = plugin._applyWithOptions(h2.ctx, { countdownSec: 10 }, {
      platform: 'win32',
      setTimeout(fn) {
        nativeScheduled += 1
        return setTimeout(fn, 15)
      },
      clearTimeout(handle) {
        nativeCleared += 1
        clearTimeout(handle)
      },
    })
    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    // First test cancel clears a real Node Timeout handle via clearTimeout
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    assert.strictEqual(nativeScheduled, 1)
    await h2.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(nativeCleared, 1, 'cancelling countdown must invoke clearTimeout on Node timer handle')

    // Now re-arm lock and let the real timer fire -> spawns rundll32 -> 5s reset timer fires -> returns to off/idle
    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'lock' } })
    rootB.status = 'running'
    h2.emit('agent/status', { agent: rootB, status: 'running' })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    const waitDeadline = Date.now() + 1000
    let stDone = null
    while (Date.now() < waitDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 15))
      stDone = (await h2.callRoute('/api/dsh-afterwork/state')).json()
      if (h2.spawned.length === 1 && stDone.state === 'idle' && stDone.mode === 'off') break
    }
    assert.strictEqual(h2.spawned.length, 1, 'lock command must spawn when countdown timer fires')
    assert.strictEqual(h2.spawned[0].argv[0], 'powershell.exe')
    assert.ok(h2.spawned[0].argv[h2.spawned[0].argv.length - 1].includes('LockWorkStation()'))
    assert.strictEqual(stDone.state, 'idle')
    assert.strictEqual(stDone.mode, 'off')
    assert.strictEqual(stDone.localExecState, 'none')
    await disposeRealHandle()
  }

  // 7l. Codex review H1: Active OS countdown monitors queued inbox work & enumeration failures and cancels `/s`
  {
    const rootA = { id: 'root-h1a', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32', osMonitorIntervalMs: 500 })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.deepStrictEqual(h.spawned[0].argv, ['shutdown.exe', '/s', '/t', '25'])

    // Queue inbox work WITHOUT emitting `agent/status: running` -> monitor tick must cancel OS shutdown immediately!
    rootA.inbox.nextTurn.push({ text: 'queued after schedule' })
    assert.strictEqual(h.flushNextTimer(), true) // fires osMonitorTimer
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 2, 'monitor must abort OS schedule when inbox work appears')
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])
    const st1 = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st1.state, 'idle')
    assert.strictEqual(st1.osScheduleState, 'none')
    assert.strictEqual(st1.mode, 'shutdown', 'mode must stay armed after inbox interrupt')

    // Once queued inbox drains and agent goes idle again, countdown re-schedules; then registry failure mid-countdown aborts it
    rootA.inbox.nextTurn.length = 0
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 3)
    assert.deepStrictEqual(h.spawned[2].argv, ['shutdown.exe', '/s', '/t', '25'])

    h.setAgentsBehavior('throw')
    assert.strictEqual(h.flushNextTimer(), true) // fires osMonitorTimer -> detects enum failure
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 4, 'monitor must abort OS schedule on registry enumeration failure')
    assert.deepStrictEqual(h.spawned[3].argv, ['shutdown.exe', '/a'])
    const st2 = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st2.state, 'idle')
    assert.strictEqual(st2.osScheduleState, 'none')
    assert.strictEqual(st2.mode, 'shutdown')
    await dispose()
  }

  // 7m. Codex review H2: Enabling onlyOnSuccess via /config during an active countdown with recorded errors cancels it
  {
    const rootA = { id: 'root-h2a', status: 'running' }
    let abortExit = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          return { done: Promise.resolve({ exitCode: abortExit, signal: null, stderr: abortExit ? 'denied' : '' }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5, onlyOnSuccess: false }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    h.emit('agent/error', { agent: rootA })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().osScheduleState, 'scheduled')

    // Enabling onlyOnSuccess must abort `/s`, keep mode armed, and record lastSkip
    const cfgOk = await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { onlyOnSuccess: true } })
    assert.strictEqual(cfgOk.status, 200)
    assert.strictEqual(h.spawned.length, 2)
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])
    const stOk = cfgOk.json()
    assert.strictEqual(stOk.onlyOnSuccess, true)
    assert.strictEqual(stOk.state, 'idle')
    assert.strictEqual(stOk.osScheduleState, 'none')
    assert.strictEqual(stOk.mode, 'shutdown')
    assert.ok(stOk.lastSkip && stOk.lastSkip.reason.includes('1 个'))

    // When `/a` fails while enabling onlyOnSuccess, /config must surface 500 error & preserve retry controls
    await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { onlyOnSuccess: false } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    h.emit('agent/error', { agent: rootA })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 3)

    abortExit = 5
    const cfgFail = await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { onlyOnSuccess: true } })
    assert.strictEqual(cfgFail.status, 500)
    assert.strictEqual(cfgFail.json().ok, false)
    assert.strictEqual(cfgFail.json().osScheduleState, 'scheduled')
    assert.strictEqual(cfgFail.json().state, 'countdown')

    abortExit = 0
    await dispose()
  }

  // 7n. Codex review H3: Permanently hung `/s` or `/a` process is bounded, enters `uncertain`, and never hangs cancel/dispose
  {
    // Part A: hung `/s /t` -> times out -> marks `uncertain` -> queued `/cancel` runs `/a` and reconciles cleanly
    const rootA = { id: 'root-h3a', status: 'running' }
    let schedKills = 0
    const neverSchedDone = deferred()
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) {
          return {
            done: neverSchedDone.promise,
            kill() {
              schedKills += 1
              neverSchedDone.resolve({ exitCode: null, signal: 'SIGTERM' })
              return true
            },
          }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)

    // Queue `/cancel` while `/s` is hung, then flush osCommandTimeoutMs -> terminates hung `/s`, sets `uncertain`, then `/a` runs!
    const cancelP = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    assert.strictEqual(h.flushNextTimer(), true) // fires osCommandTimeoutMs
    const cancelRes = await withTimeout(cancelP, 2000, 'cancel after hung /s')
    assert.strictEqual(schedKills, 1, 'hung /s process should be terminated on timeout')
    assert.strictEqual(cancelRes.status, 200)
    assert.strictEqual(cancelRes.json().osScheduleState, 'none')
    assert.strictEqual(cancelRes.json().mode, 'off')
    assert.strictEqual(h.spawned.length, 2)
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])
    await dispose()

    // Part B: hung `/a` -> times out -> settles inflightCancel with 500 -> retry `/cancel` succeeds;
    //         U1: while surviving `/a` handle is still alive (failed kill), replacement OS schedule is blocked until it exits!
    const rootB = { id: 'root-h3b', status: 'running' }
    let abortAttempts = 0
    let abortKills = 0
    const survivingAbortDone = deferred()
    const h2 = createHarness({
      agents: [rootB],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortAttempts += 1
          if (abortAttempts === 1) {
            return { done: survivingAbortDone.promise, kill() { abortKills += 1; return false } }
          }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose2 = h2.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()

    const firstCancelP = h2.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    assert.strictEqual(h2.flushNextTimer(), true) // fires osCommandTimeoutMs for hung `/a`
    const firstCancelRes = await withTimeout(firstCancelP, 2000, 'first cancel after hung /a')
    assert.strictEqual(abortKills, 1)
    assert.strictEqual(firstCancelRes.status, 500)
    assert.strictEqual(firstCancelRes.json().osScheduleState, 'scheduled')
    assert.strictEqual(firstCancelRes.json().pendingAbortHandleCount, 1)

    // Second cancel must start a fresh `/a` attempt instead of hanging on the first promise!
    const retryCancelRes = await withTimeout(h2.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' }), 2000, 'retry cancel')
    assert.strictEqual(retryCancelRes.status, 200)
    assert.strictEqual(retryCancelRes.json().osScheduleState, 'none')
    assert.strictEqual(retryCancelRes.json().pendingAbortHandleCount, 1, 'surviving /a handle remains tracked until exit')
    assert.strictEqual(abortAttempts, 2)

    // U1: Attempting to arm `restart` while surviving `/a` is still running must be blocked with 409 (no `/r` dispatched!)
    const blockedRestart = await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(blockedRestart.status, 409, 'must refuse arming replacement OS schedule while old /a is still alive')
    assert.strictEqual(blockedRestart.json().mode, 'off')
    assert.ok(blockedRestart.json().error.includes('shutdown /a'))
    assert.strictEqual(h2.spawned.length, 3)

    // Once the surviving `/a` finally exits, replacement `restart` can arm and schedule cleanly!
    survivingAbortDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    assert.strictEqual((await h2.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 0)

    const okRestart = await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(okRestart.status, 200)
    rootB.status = 'running'
    h2.emit('agent/status', { agent: rootB, status: 'running' })
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 4)
    assert.deepStrictEqual(h2.spawned[3].argv, ['shutdown.exe', '/r', '/t', '25'])
    await dispose2()

    // Part C (U1): Even when OS mode stays armed (automatic cancel with disarm=false had a surviving `/a`),
    // a subsequent batch completion must NOT dispatch a replacement `/r` while the old `/a` is still alive!
    const rootC = { id: 'root-h3c', status: 'running' }
    let abortC = 0
    const survivingAutoAbortDone = deferred()
    const h3 = createHarness({
      agents: [rootC],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortC += 1
          if (abortC === 1) return { done: survivingAutoAbortDone.promise, kill() { return false } }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose3 = h3.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h3.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    rootC.status = 'idle'
    h3.emit('agent/status', { agent: rootC, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h3.spawned.length, 1)

    // New task triggers automatic cancel (`disarm: false`), whose first `/a` hangs & survives
    rootC.status = 'running'
    h3.emit('agent/status', { agent: rootC, status: 'running' })
    await flushMicrotasks()
    const tAuto = h3.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tAuto)
    tAuto.cleared = true
    tAuto.fn()
    await flushMicrotasks()
    assert.strictEqual((await h3.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 1)

    // Another running event retries auto-cancel cleanly (second `/a` exits 0, keeping mode='restart')
    h3.emit('agent/status', { agent: rootC, status: 'running' })
    await flushMicrotasks()
    assert.strictEqual(abortC, 2)
    assert.strictEqual((await h3.callRoute('/api/dsh-afterwork/state')).json().osScheduleState, 'none')

    // Task completes while first `/a` is STILL surviving -> startCountdown must block dispatching replacement `/r`!
    rootC.status = 'idle'
    h3.emit('agent/status', { agent: rootC, status: 'idle' })
    await flushMicrotasks()
    const stBlocked = (await h3.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stBlocked.osScheduleState, 'none', 'must not dispatch replacement /r while old /a survives')
    assert.strictEqual(stBlocked.state, 'idle')
    assert.ok(stBlocked.lastError && stBlocked.lastError.message.includes('shutdown /a'))
    assert.strictEqual(h3.spawned.length, 3)

    survivingAutoAbortDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    await dispose3()

    // Part D (Codex review V1): Rejected `/arm` (409) overlapping an in-flight manual `/cancel` MUST NOT invalidate disarm!
    const rootD = { id: 'root-v1', status: 'running' }
    let abortD = 0
    const survivingAbortD = deferred()
    const secondAbortD = deferred()
    const h4 = createHarness({
      agents: [rootD],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortD += 1
          if (abortD === 1) return { done: survivingAbortD.promise, kill() { return false } }
          if (abortD === 2) return { done: secondAbortD.promise }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose4 = h4.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h4.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootD.status = 'idle'
    h4.emit('agent/status', { agent: rootD, status: 'idle' })
    await flushMicrotasks()

    // First `/disarm` -> first `/a` times out and survives
    const disarm1P = h4.callRoute('/api/dsh-afterwork/disarm', { method: 'POST' })
    await flushMicrotasks()
    const tV1 = h4.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tV1)
    tV1.cleared = true
    tV1.fn()
    const disarm1Res = await withTimeout(disarm1P, 2000, 'V1 first disarm')
    assert.strictEqual(disarm1Res.status, 500)

    // Retry `/cancel` (second `/a` kept pending)
    const retryCancelP = h4.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    assert.strictEqual(abortD, 2)

    // Overlapping `/arm { mode: 'restart' }` is rejected with HTTP 409 because first `/a` still survives
    const rejectedArm = await h4.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(rejectedArm.status, 409)

    // Now complete second `/a` -> MUST finish with mode='off' (rejected arm must not have invalidated disarmSeq!)
    secondAbortD.resolve({ exitCode: 0, signal: null })
    const retryCancelResV1 = await withTimeout(retryCancelP, 2000, 'V1 retry cancel')
    assert.strictEqual(retryCancelResV1.status, 200)
    assert.strictEqual(retryCancelResV1.json().mode, 'off', 'V1: rejected 409 arm must not prevent manual disarm from closing mode')
    assert.strictEqual(retryCancelResV1.json().osScheduleState, 'none')

    // Let original abort exit and run a new task -> must NOT schedule a shutdown!
    survivingAbortD.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    rootD.status = 'running'
    h4.emit('agent/status', { agent: rootD, status: 'running' })
    rootD.status = 'idle'
    h4.emit('agent/status', { agent: rootD, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h4.spawned.length, 3, 'V1: subsequent task completion after disarm must not schedule shutdown')
    await dispose4()

    // Part E (Codex review V2): Surviving abort handle persists across plugin disposal and reapplication on the same host
    const rootE = { id: 'root-v2', status: 'running' }
    let abortE = 0
    const survivingAbortE = deferred()
    const h5 = createHarness({
      agents: [rootE],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortE += 1
          if (abortE === 1) return { done: survivingAbortE.promise, kill() { return false } }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose5a = h5.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h5.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootE.status = 'idle'
    h5.emit('agent/status', { agent: rootE, status: 'idle' })
    await flushMicrotasks()

    const c1P = h5.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    const tV2 = h5.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tV2)
    tV2.cleared = true
    tV2.fn()
    assert.strictEqual((await withTimeout(c1P, 2000, 'V2 cancel1')).status, 500)
    assert.strictEqual((await h5.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })).status, 200)
    assert.strictEqual((await h5.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 1)

    // Dispose, evict CommonJS module cache, and reapply plugin on the same host while first `/a` is STILL running!
    await dispose5a()
    const indexModulePath = require.resolve('../index.js')
    delete require.cache[indexModulePath]
    const reloadedPlugin = require('../index.js')
    const dispose5b = reloadedPlugin._applyWithOptions(h5.ctx, { countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      setTimeout: h5.setTimeout,
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })
    assert.strictEqual((await h5.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 1, 'V2: surviving /a must persist across reload')
    const blockedAfterReload = await h5.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(blockedAfterReload.status, 409, 'V2: replacement restart must remain blocked after reload until old /a exits')

    // Once old `/a` exits, reloaded plugin allows arming & scheduling cleanly
    survivingAbortE.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    assert.strictEqual((await h5.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 0)
    assert.strictEqual((await h5.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })).status, 200)
    await dispose5b()

    // Part F (Codex review W1): Two overlapping OS-mode `/arm` requests waiting on the same surviving `/a`
    // MUST resolve in arrival order (latest request wins -> `restart` executes `/r`, NOT `shutdown` `/s`)!
    const rootF = { id: 'root-w1', status: 'running' }
    let abortF = 0
    const survivingAbortF = deferred()
    const killPendingF = deferred()
    const h6 = createHarness({
      agents: [rootF],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortF += 1
          if (abortF === 1) return { done: survivingAbortF.promise, kill() { return killPendingF.promise } }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose6 = h6.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h6.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootF.status = 'idle'
    h6.emit('agent/status', { agent: rootF, status: 'idle' })
    await flushMicrotasks()

    const cF1P = h6.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    // Fire osCommandTimeoutMs (100ms), then osKillConfirmMs (50ms) so first `/a` times out & survives
    const tF1 = h6.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tF1)
    tF1.cleared = true
    tF1.fn()
    await flushMicrotasks()
    const tF2 = h6.timers.find((t) => !t.cleared && t.ms === 50)
    assert.ok(tF2)
    tF2.cleared = true
    tF2.fn()
    assert.strictEqual((await withTimeout(cF1P, 2000, 'W1 cancel1')).status, 500)
    assert.strictEqual((await h6.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })).status, 200)

    // Overlap two OS-mode `/arm` requests while reaping awaits the same surviving `/a`: shutdown first, then restart!
    const armShutdownP = h6.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    const armRestartP = h6.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    await flushMicrotasks()

    // Now the surviving `/a` exits -> BOTH reap waits complete; latest request (`restart`) MUST win!
    survivingAbortF.resolve({ exitCode: 0, signal: null })
    const [resShutdown, resRestart] = await withTimeout(Promise.all([armShutdownP, armRestartP]), 2000, 'W1 overlapping arms')
    assert.strictEqual(resShutdown.status, 200)
    assert.strictEqual(resRestart.status, 200)
    const stW1 = (await h6.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stW1.mode, 'restart', 'W1: latest arriving /arm (restart) must win over earlier shutdown')

    rootF.status = 'running'
    h6.emit('agent/status', { agent: rootF, status: 'running' })
    rootF.status = 'idle'
    h6.emit('agent/status', { agent: rootF, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h6.spawned.length, 4)
    assert.deepStrictEqual(h6.spawned[3].argv, ['shutdown.exe', '/r', '/t', '25'], 'W1: actual command must be /r, not /s')
    await dispose6()

    // Part G (Codex review W2): Production `apply()` preserves surviving `/a` tracking across fresh CommonJS module reload
    if (process.platform === 'win32') {
      const indexPath = require.resolve('../index.js')
      const origSetTimeout = global.setTimeout
      const origClearTimeout = global.clearTimeout
      const prodTimers = []
      const survivingAbortProd = deferred()
      let abortProdCalls = 0
      const rootG = { id: 'root-w2', status: 'running' }
      const h7 = createHarness({
        agents: [rootG],
        spawn(spec) {
          if (spec.argv.includes('/a')) {
            abortProdCalls += 1
            if (abortProdCalls === 1) return { done: survivingAbortProd.promise, kill() { return false } }
            return { done: Promise.resolve({ exitCode: 0, signal: null }) }
          }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        },
      })
      try {
        global.setTimeout = (fn, ms) => {
          const item = { fn, ms, cleared: false }
          prodTimers.push(item)
          return item
        }
        global.clearTimeout = (ref) => { if (ref && typeof ref === 'object') ref.cleared = true }

        // Load fresh module instance #1 and call production `apply()`
        delete require.cache[indexPath]
        const mod1 = require('../index.js')
        const disposeProd1 = mod1.apply(h7.ctx, { countdownSec: 15, marginSec: 5 })
        await h7.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
        rootG.status = 'idle'
        h7.emit('agent/status', { agent: rootG, status: 'idle' })
        await flushMicrotasks()

        const cProdP = h7.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
        await flushMicrotasks()
        const abortTimer = prodTimers.find((t) => !t.cleared && t.ms === 5000)
        assert.ok(abortTimer, 'W2: production abort timeout timer must be scheduled')
        abortTimer.cleared = true
        abortTimer.fn()
        assert.strictEqual((await withTimeout(cProdP, 2000, 'W2 first cancel')).status, 500)
        assert.strictEqual((await h7.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })).status, 200)
        assert.strictEqual((await h7.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 1)
        await disposeProd1()

        // Evict CommonJS cache and load fresh module instance #2 -> must STILL see surviving `/a`!
        delete require.cache[indexPath]
        const mod2 = require('../index.js')
        const disposeProd2 = mod2.apply(h7.ctx, { countdownSec: 15, marginSec: 5 })
        assert.strictEqual((await h7.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 1, 'W2: production surviving /a must survive CJS module reload')
        const blockedProd = await h7.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
        assert.strictEqual(blockedProd.status, 409, 'W2: fresh reloaded module must still block replacement restart')

        // Resolve surviving `/a` -> registry clears cleanly
        survivingAbortProd.resolve({ exitCode: 0, signal: null })
        await flushMicrotasks()
        assert.strictEqual((await h7.callRoute('/api/dsh-afterwork/state')).json().pendingAbortHandleCount, 0)
        assert.strictEqual((await h7.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })).status, 200)
        await disposeProd2()
      } finally {
        survivingAbortProd.resolve({ exitCode: 0, signal: null })
        global.setTimeout = origSetTimeout
        global.clearTimeout = origClearTimeout
      }
    }
  }

  // 7o. Codex review H4 & M6: Fresh baseline on arm from off (H4) + bounded completion retry while armed (M6)
  {
    // H4: active agent while off -> registry throws on idle -> arm while still throwing -> recover + duplicate idle -> MUST NOT trigger
    const rootA = { id: 'root-h4', status: 'running' }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    h.setAgentsBehavior('throw')
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    h.setAgentsBehavior('normal')
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0, 'arming from off during registry failure must clear stale batchActive')

    // Fresh task after arming triggers normally
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    await dispose()

    // M6: already armed -> transient enumeration failure on final idle -> bounded retry triggers once registry recovers
    const rootB = { id: 'root-m6', status: 'running' }
    const h2 = createHarness({ agents: [rootB] })
    const dispose2 = h2.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      completionRetryIntervalMs: 500,
      completionRetryMaxAttempts: 3,
    })
    await h2.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    h2.setAgentsBehavior('throw')
    rootB.status = 'idle'
    h2.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 0)

    // Still failing on attempt 1 -> schedules attempt 2
    assert.strictEqual(h2.flushNextTimer(), true)
    assert.strictEqual(h2.spawned.length, 0)

    // Registry recovers before attempt 2 -> schedules shutdown automatically!
    h2.setAgentsBehavior('normal')
    assert.strictEqual(h2.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h2.spawned.length, 1, 'bounded completion retry must trigger once enumeration recovers')
    assert.deepStrictEqual(h2.spawned[0].argv, ['shutdown.exe', '/s', '/t', '25'])
    await dispose2()

    // M6 disarm cancels pending completion retry
    const rootC = { id: 'root-m6c', status: 'running' }
    const h3 = createHarness({ agents: [rootC] })
    const dispose3 = h3.apply({ countdownSec: 20, marginSec: 5 }, {
      platform: 'win32',
      completionRetryIntervalMs: 500,
      completionRetryMaxAttempts: 3,
    })
    await h3.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    h3.setAgentsBehavior('throw')
    rootC.status = 'idle'
    h3.emit('agent/status', { agent: rootC, status: 'idle' })
    await h3.callRoute('/api/dsh-afterwork/disarm', { method: 'POST' })
    h3.setAgentsBehavior('normal')
    assert.strictEqual(h3.flushNextTimer(), false, 'disarm must cancel pending completion retry timer')
    assert.strictEqual(h3.spawned.length, 0)
    await dispose3()
  }

  // 7p. Codex review H5: `shutdown /a` exit code 1116 (ERROR_NO_SHUTDOWN_IN_PROGRESS) reconciles cleanly
  {
    const rootA = { id: 'root-h5', status: 'running' }
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          return { done: Promise.resolve({ exitCode: 1116, signal: null, stderr: 'No shutdown in progress' }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)

    const cancel1116 = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancel1116.status, 200, 'exit code 1116 must be treated as confirmed reconciliation')
    assert.strictEqual(cancel1116.json().ok, true)
    assert.strictEqual(cancel1116.json().osScheduleState, 'none')
    assert.strictEqual(cancel1116.json().state, 'idle')
    assert.strictEqual(cancel1116.json().mode, 'off')
    await dispose()
    assert.strictEqual(h.routes.size, 0)
  }

  // 7q. Codex review M5: OS countdown deadline & firedTimer reflect actual dispatch timing after resolver delay
  {
    let clock = 1_700_000_000_000
    const rootA = { id: 'root-m5', status: 'running' }
    const resolveDef = deferred()
    const h = createHarness({
      agents: [rootA],
      resolveExecutable() { return resolveDef.promise },
    })
    const dispose = h.apply({ countdownSec: 10, marginSec: 5 }, {
      platform: 'win32',
      now: () => clock,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // While resolving executable, osScheduleState is `pending` and deadline is 0 (not yet dispatched)
    const stPending = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stPending.osScheduleState, 'pending')
    assert.strictEqual(stPending.deadline, 0)

    // Advance wall clock by 20s before resolver finishes!
    clock += 20_000
    resolveDef.resolve('shutdown.exe')
    await flushMicrotasks()

    const stScheduled = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stScheduled.osScheduleState, 'scheduled')
    assert.strictEqual(stScheduled.deadline, clock + 10_000, 'deadline must be derived from actual dispatch time')
    // firedTimer should be scheduled for (10 + 5 + 5) * 1000 = 20_000ms from dispatch, NOT already expired!
    const firedEntry = h.timers.find((t) => !t.cleared && t.ms === 20_000)
    assert.ok(firedEntry, 'firedTimer must reflect effective OS deadline from actual dispatch time')
    await dispose()
  }

  // 7r. Codex review M1 & R7: scripts/submit-to-awesome.mjs parses as valid ESM, exits cleanly on missing GH_TOKEN,
  //     and rejects / exits nonzero when PR creation fails (without contacting GitHub)
  {
    const { pathToFileURL } = require('node:url')
    const scriptPath = path.join(__dirname, '..', 'scripts', 'submit-to-awesome.mjs')
    const syntax = spawnSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' })
    assert.strictEqual(syntax.status, 0, `submit-to-awesome.mjs syntax check failed: ${syntax.stderr}`)
    const env = Object.assign({}, process.env)
    delete env.GH_TOKEN
    const run = spawnSync(process.execPath, [scriptPath], { env, encoding: 'utf8' })
    assert.strictEqual(run.status, 1)
    assert.ok(run.stderr.includes('GH_TOKEN not set'), `expected GH_TOKEN guard, got: ${run.stderr}`)
    assert.ok(!run.stderr.includes('ReferenceError'), `must not throw ESM ReferenceError: ${run.stderr}`)

    // R7 + AW-03 + AW-05 + AW-09 + AW-10: Mocked submission checks fork-readiness polling, isolated temp child,
    // spaces in workDir, credential-free push + GIT_ASKPASS + stripped clone env, entry-only staging on README failure,
    // sanitized push error (no token leak), and nonzero rejection on PR HTTP 422!
    const mod = await import(pathToFileURL(scriptPath).href)
    const secretToken = 'ghp_SUPER_SECRET_TEST_TOKEN_123456'
    const callerWorkDir = path.join(fakeHome, 'caller dir with spaces')
    fs.mkdirSync(callerWorkDir, { recursive: true })
    const sentinelFile = path.join(callerWorkDir, 'keep-me.txt')
    fs.writeFileSync(sentinelFile, 'must survive submit()', 'utf8')

    let forkPollCount = 0
    const recordedExecs = []
    let failPush = false
    const mockReq = async (method, urlPath) => {
      if (urlPath === '/user') return { status: 200, json: { login: 'tester' }, text: '{}' }
      if (urlPath === '/repos/tester/dsh-afterwork') {
        return {
          status: 200,
          json: { created_at: new Date(Date.now() - 5 * 86400000).toISOString(), topics: ['dsh-plugin'] },
          text: '{}',
        }
      }
      if (urlPath.includes('/commits')) return { status: 200, json: new Array(12).fill({}), text: '[]' }
      if (urlPath.endsWith('/forks')) return { status: 202, json: { full_name: 'tester/custom-fork-name' }, text: '{}' }
      if (urlPath === '/repos/tester/custom-fork-name') {
        forkPollCount += 1
        // Simulate async fork availability: 404 on first poll, 200 on second poll (AW-09)
        return forkPollCount === 1
          ? { status: 404, json: { message: 'Not Found' }, text: 'Not Found' }
          : { status: 200, json: { full_name: 'tester/custom-fork-name' }, text: '{}' }
      }
      if (urlPath.endsWith('/pulls')) return { status: 422, json: { message: 'A pull request already exists' }, text: '{"message":"A pull request already exists"}' }
      return { status: 404, json: null, text: '' }
    }
    const mockExecFile = (file, args, opts) => {
      recordedExecs.push({ file, args: [...args], opts })
      // Make README generator fail to verify AW-10 (stages only entry yml, not `-A`) and AW-03 (stripped env)
      if (args.includes('scripts/generate-readme.mjs')) {
        throw new Error('simulated generator failure')
      }
      if (failPush && file === 'git' && args.includes('push')) {
        throw new Error(`simulated push failure mentioning ${secretToken}`)
      }
      return ''
    }

    // AW-13: Verify real npm-cli.js resolution and execution via process.execPath (--version, no network/install)
    const resolvedNpmCli = mod.resolveNpmCliPath()
    assert.ok(resolvedNpmCli && resolvedNpmCli.endsWith('npm-cli.js'), `AW-13: expected npm-cli.js path, got: ${resolvedNpmCli}`)
    const npmVer = spawnSync(process.execPath, [resolvedNpmCli, '--version'], { encoding: 'utf8' })
    assert.strictEqual(npmVer.status, 0, `AW-13: running npm-cli.js via process.execPath failed: ${npmVer.stderr}`)
    assert.match(npmVer.stdout.trim(), /^\d+\.\d+\.\d+/, `AW-13: expected semver output, got: ${npmVer.stdout}`)

    // AW-14: Pass a relative workDir so clone destination and cleanup must still resolve to absolute paths
    const relWorkDir = path.relative(process.cwd(), callerWorkDir)
    assert.ok(!path.isAbsolute(relWorkDir), 'test setup: relWorkDir should be relative')

    await assert.rejects(
      () => mod.submit({
        token: secretToken,
        req: mockReq,
        execFile: mockExecFile,
        workDir: relWorkDir,
        npmCliPath: resolvedNpmCli,
        forkPollRetries: 3,
        forkPollDelayMs: 0,
        env: { ...process.env, GH_TOKEN: secretToken, GITHUB_TOKEN: secretToken, NPM_TOKEN: 'npm_secret' },
      }),
      /PR FAIL 422/,
      'PR creation failure must reject so automation receives nonzero exit'
    )
    // AW-05: Caller workDir and its pre-existing files MUST remain intact; invocation temp child cleaned up
    assert.strictEqual(fs.existsSync(sentinelFile), true, 'AW-05: caller workDir contents must not be deleted')
    assert.strictEqual(fs.readdirSync(callerWorkDir).length, 1, 'AW-05: invocation temp child must be cleaned up')
    // AW-09 & AW-14: Fork readiness polled until 200, and clone passed explicit ABSOLUTE destination
    assert.strictEqual(forkPollCount, 2, 'AW-09: must poll fork readiness until HTTP 200')
    const cloneCall = recordedExecs.find((c) => c.file === 'git' && c.args[0] === 'clone')
    assert.ok(cloneCall && cloneCall.args.length === 5 && path.isAbsolute(cloneCall.args[4]) && cloneCall.args[4].endsWith(path.sep + 'repo'), 'AW-09/AW-14: git clone must specify explicit absolute destination')
    // AW-03: No token in any argv; clone/npm/generator envs have GH_TOKEN/GITHUB_TOKEN/NPM_TOKEN stripped; push uses GIT_ASKPASS
    for (const c of recordedExecs) {
      assert.ok(!c.args.join(' ').includes(secretToken), 'AW-03: secret token must never appear in execFile argv')
    }
    const npmCall = recordedExecs.find((c) => c.file === process.execPath && c.args[0] === resolvedNpmCli)
    assert.ok(npmCall, 'AW-13: npm install should be invoked via process.execPath + npm-cli.js')
    assert.strictEqual(npmCall.opts.env.GH_TOKEN, undefined, 'AW-03: GH_TOKEN must be stripped from cloned-repo npm install env')
    assert.strictEqual(npmCall.opts.env.GITHUB_TOKEN, undefined)
    assert.strictEqual(npmCall.opts.env.NPM_TOKEN, undefined)
    const genCall = recordedExecs.find((c) => c.args.includes('scripts/generate-readme.mjs'))
    assert.strictEqual(genCall.opts.env.GH_TOKEN, undefined, 'AW-03: GH_TOKEN must be stripped from cloned-repo README generator env')
    const pushCall = recordedExecs.find((c) => c.file === 'git' && c.args.includes('push'))
    assert.ok(pushCall && pushCall.opts.env.GIT_ASKPASS && pushCall.opts.env.DSH_SUBMIT_GIT_TOKEN === secretToken, 'AW-03: git push must use GIT_ASKPASS')
    // AW-10: After README generator failed, `git add` must stage ONLY the entry file (no `-A`)
    const addCall = recordedExecs.find((c) => c.file === 'git' && c.args[0] === 'add')
    assert.deepStrictEqual(addCall.args, ['add', '--', 'data/plugins/tester__dsh-afterwork.yml'], 'AW-10: failed README gen must stage only entry yml')

    // AW-03: Failed `git push` error message must NOT leak secretToken
    failPush = true
    forkPollCount = 0
    await assert.rejects(
      () => mod.submit({
        token: secretToken,
        req: mockReq,
        execFile: mockExecFile,
        workDir: callerWorkDir,
        forkPollRetries: 3,
        forkPollDelayMs: 0,
      }),
      (err) => {
        assert.ok(err && err.message.includes('GIT PUSH FAIL'))
        assert.ok(!err.message.includes(secretToken), 'AW-03: failed push error must redact GH_TOKEN')
        assert.ok(err.message.includes('[REDACTED]'))
        return true
      }
    )
    assert.strictEqual(fs.existsSync(sentinelFile), true, 'AW-05: caller workDir must survive failed push cleanup')
  }

  // 7s. Codex review R1: Timed-out scheduling that exits with SIGTERM or rejects during kill race MUST stay uncertain & run `/a`
  for (const terminationKind of ['signal', 'reject']) {
    const rootA = { id: `root-r1-${terminationKind}`, status: 'running' }
    const schedDone = deferred()
    const killPromise = deferred() // kill() promise stays pending so `handle.done` wins the termination race
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) {
          return {
            done: schedDone.promise,
            kill() {
              if (terminationKind === 'signal') schedDone.resolve({ exitCode: null, signal: 'SIGTERM' })
              else schedDone.reject(new Error('killed by signal'))
              return killPromise.promise
            },
          }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 10, marginSec: 0 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    const cancelP = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    const timeoutTimer = h.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(timeoutTimer, `R1 (${terminationKind}): scheduling timeout timer must exist`)
    timeoutTimer.cleared = true
    timeoutTimer.fn()
    const cancelRes = await withTimeout(cancelP, 2000, `R1 cancel (${terminationKind})`)
    assert.strictEqual(cancelRes.status, 200)
    assert.strictEqual(h.spawned.length, 2, `R1 (${terminationKind}): must execute shutdown /a before reporting cancellation`)
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])
    assert.strictEqual(cancelRes.json().osScheduleState, 'none')
    assert.strictEqual(cancelRes.json().mode, 'off')
    await dispose()
  }

  // 7t. Codex review R2: Surviving `/s` process after failed kill prevents `1116` from clearing recovery; late `/s` ok triggers auto `/a`
  {
    const rootA = { id: 'root-r2', status: 'running' }
    const schedDone = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) {
          return { done: schedDone.promise, kill() { return false } }
        }
        abortCalls += 1
        if (abortCalls === 1) {
          return { done: Promise.resolve({ exitCode: 1116, signal: null, stderr: 'No shutdown in progress' }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 15, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // Trigger timeout -> kill() returns false -> surviving `/s` handle retained, osScheduleState='uncertain'
    const timeoutTimer = h.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(timeoutTimer)
    timeoutTimer.cleared = true
    timeoutTimer.fn()
    await flushMicrotasks()
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().osScheduleState, 'uncertain')

    // User cancels -> `/a` returns 1116, but surviving `/s` is STILL alive -> MUST NOT report success or clear recovery!
    const cancel1 = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancel1.status, 500, '1116 while surviving /s is still alive must NOT clear recovery state')
    assert.strictEqual(cancel1.json().osScheduleState, 'uncertain')
    assert.strictEqual(abortCalls, 1)

    // Now the surviving `/s` completes late with exitCode 0 -> plugin must immediately issue a reconciling `/a` and honor disarm!
    schedDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks(24)
    assert.strictEqual(abortCalls, 2, 'late /s completion must trigger automatic shutdown /a reconciliation')
    const stFinal = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stFinal.osScheduleState, 'none')
    assert.strictEqual(stFinal.state, 'idle')
    assert.strictEqual(stFinal.mode, 'off', 'prior explicit disarm intent must be honored after late reconciliation')
    await dispose()
  }

  // 7u. Codex review R3: Changing countdownSec via /config during resolution must NOT desync active deadline from Windows `/t`
  {
    let clock = 1_700_000_000_000
    const rootA = { id: 'root-r3', status: 'running' }
    const resolveDef = deferred()
    const h = createHarness({
      agents: [rootA],
      resolveExecutable() { return resolveDef.promise },
    })
    const dispose = h.apply({ countdownSec: 10, marginSec: 0 }, {
      platform: 'win32',
      now: () => clock,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // Update countdownSec to 600 while executable resolution is still pending
    const cfgRes = await h.callRoute('/api/dsh-afterwork/config', { method: 'POST', body: { countdownSec: 600 } })
    assert.strictEqual(cfgRes.status, 200)
    assert.strictEqual(cfgRes.json().countdownSec, 600)

    clock += 2_000
    resolveDef.resolve('shutdown.exe')
    await flushMicrotasks()

    assert.deepStrictEqual(h.spawned[0].argv, ['shutdown.exe', '/s', '/t', '10'])
    const st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.deadline, clock + 10_000, 'active deadline must use snapshotted 10s, NOT mutated 600s')
    const firedEntry = h.timers.find((t) => !t.cleared && t.ms === 15_000)
    assert.ok(firedEntry, 'firedTimer must also use snapshotted 10s + 0 margin + 5s slack')
    await dispose()
  }

  // 7v. Codex review R4: Production timeout defaults vs minimum 10s/0-margin countdown + OS monitor starts at dispatch
  {
    const rootA = { id: 'root-r4', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const schedDone = deferred()
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) {
          return {
            done: schedDone.promise,
            kill() {
              schedDone.resolve({ exitCode: null, signal: 'SIGTERM' })
              return true
            },
          }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    // Use production defaults (do NOT override osCommandTimeoutMs / osKillConfirmMs / osMonitorIntervalMs)
    const dispose = h.apply({ countdownSec: 10, marginSec: 0 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // While `/s /t 10` is still pending, BOTH the 1s OS monitor AND a bounded scheduling timeout (< 10s) must be active!
    const activeTimers = h.timers.filter((t) => !t.cleared)
    assert.ok(activeTimers.some((t) => t.ms === 1000), '1s OS readiness monitor must start immediately at dispatch')
    const schedTimer = activeTimers.find((t) => t.ms > 1000)
    assert.ok(schedTimer && schedTimer.ms <= 4000, `scheduling timeout (${schedTimer && schedTimer.ms}ms) must leave ample margin before 10s OS deadline`)

    // Queue inbox work while `/s` is hung -> monitor queues cancel, then scheduling timeout fires -> `/a` aborts well before 10s!
    rootA.inbox.nextTurn.push({ text: 'urgent work during pending /s' })
    const monTimer = activeTimers.find((t) => t.ms === 1000)
    monTimer.cleared = true
    monTimer.fn()
    await flushMicrotasks()
    schedTimer.cleared = true
    schedTimer.fn()
    await flushMicrotasks(24)
    assert.strictEqual(h.spawned.length, 2, 'monitor + bounded timeout must issue shutdown /a before 10s deadline')
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])
    await dispose()
  }

  // 7w. Codex review R6: Failed manual /disarm preserves disarm intent across automatic OS-monitor recovery
  {
    const rootA = { id: 'root-r6', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    let abortAttempt = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/a')) {
          abortAttempt += 1
          if (abortAttempt === 1) return { done: Promise.resolve({ exitCode: 5, signal: null, stderr: 'access denied' }) }
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32', osMonitorIntervalMs: 500 })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // Manual /disarm fails (exitCode 5) -> returns HTTP 500 and restarts monitor
    const disarmFail = await h.callRoute('/api/dsh-afterwork/disarm', { method: 'POST' })
    assert.strictEqual(disarmFail.status, 500)
    assert.strictEqual(disarmFail.json().osScheduleState, 'scheduled')

    // Queued work triggers automatic monitor retry (`disarm: false`), which succeeds -> MUST honor prior manual disarm!
    rootA.inbox.nextTurn.push({ text: 'queued' })
    const monTimer = h.timers.find((t) => !t.cleared && t.ms === 500)
    assert.ok(monTimer)
    monTimer.cleared = true
    monTimer.fn()
    await flushMicrotasks(24)

    const stAfter = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stAfter.osScheduleState, 'none')
    assert.strictEqual(stAfter.mode, 'off', 'automatic recovery after failed manual disarm must preserve disarm intent')

    // Finishing the queued work must NOT schedule a new shutdown
    rootA.inbox.nextTurn.length = 0
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 3, 'no new /s may be scheduled after preserved disarm completed')
    await dispose()
  }

  // 7x. Codex review T1: Surviving `/s` completes BETWEEN `/a` dispatch and `/a` returning 1116 -> MUST issue final verification `/a`
  {
    const rootA = { id: 'root-t1', status: 'running' }
    const schedDone = deferred()
    const firstAbortDone = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) {
          return { done: schedDone.promise, kill() { return false } }
        }
        abortCalls += 1
        if (abortCalls === 1) return { done: firstAbortDone.promise }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 15, marginSec: 5 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // Timeout `/s` -> survives termination -> osScheduleState='uncertain'
    const timeoutTimer = h.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(timeoutTimer)
    timeoutTimer.cleared = true
    timeoutTimer.fn()
    await flushMicrotasks()

    // Start `/cancel` -> first `/a` is now in flight
    const cancelP = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    assert.strictEqual(abortCalls, 1)

    // Surviving `/s` completes with exitCode 0 BEFORE first `/a` resolves with 1116!
    schedDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    firstAbortDone.resolve({ exitCode: 1116, signal: null, stderr: 'No shutdown in progress' })

    const cancelRes = await withTimeout(cancelP, 2000, 'T1 cancel')
    assert.strictEqual(cancelRes.status, 200)
    assert.strictEqual(abortCalls, 2, 'T1: must run final verification /a when surviving /s settled during 1116 abort')
    assert.deepStrictEqual(h.spawned.map((s) => s.argv), [
      ['shutdown.exe', '/s', '/t', '20'],
      ['shutdown.exe', '/a'],
      ['shutdown.exe', '/a'],
    ])
    assert.strictEqual(cancelRes.json().osScheduleState, 'none')
    assert.strictEqual(cancelRes.json().mode, 'off')
    await dispose()
  }

  // 7y. Codex review AW-01 & T2: Successful `/a` (exit 0) MUST NOT discard a still-running `/s` handle;
  //     once `/s` exits and final post-exit `/a` reconciles it, a replacement `restart` runs cleanly without interference
  {
    const rootA = { id: 'root-aw01', status: 'running' }
    const oldSchedDone = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) {
          return { done: oldSchedDone.promise, kill() { return false } }
        }
        if (spec.argv.includes('/a')) {
          abortCalls += 1
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 10, marginSec: 0 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    // 1. Schedule shutdown A -> times out and survives termination
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    const timeoutTimer = h.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(timeoutTimer)
    timeoutTimer.cleared = true
    timeoutTimer.fn()
    await flushMicrotasks()

    // 2. Cancel A while old `/s` is STILL running: even though `/a` returns exitCode 0 (could have cancelled
    //    an unrelated app's shutdown!), plugin MUST keep recovery state active and refuse to report success (AW-01)!
    const cancelWhileAlive = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancelWhileAlive.status, 500, 'AW-01: exitCode 0 from /a must not clear recovery while /s is still alive')
    assert.strictEqual(cancelWhileAlive.json().osScheduleState, 'uncertain')
    assert.strictEqual(abortCalls, 1)

    // Replacement OS schedule must ALSO stay blocked (HTTP 409) while old `/s` is still alive, without losing prior disarm!
    const blockedRestart = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(blockedRestart.status, 409)

    // 3. Old `/s` finally finishes (exitCode 0) -> triggers automatic post-exit `/a` reconciliation & honors disarm!
    oldSchedDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks(24)
    const stReconciled = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stReconciled.osScheduleState, 'none')
    assert.strictEqual(stReconciled.mode, 'off')
    assert.strictEqual(abortCalls, 2, 'post-exit reconciliation must issue final /a after old /s exits')

    // 4. Now arm restart B and complete a new task -> restart B runs cleanly!
    const armB = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(armB.status, 200)
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    const stB = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stB.countdownMode, 'restart')
    assert.strictEqual(stB.state, 'countdown')
    assert.strictEqual(stB.osScheduleState, 'scheduled')
    await dispose()
  }

  // 7aa. Codex review AW-02: Fired timer must NOT stop monitor while `/s` is still alive; late `/s` success auto-aborts ambiguous schedule
  {
    const rootA = { id: 'root-aw02', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const schedDone = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) return { done: schedDone.promise, kill() { return false } }
        if (spec.argv.includes('/a')) {
          abortCalls += 1
          return { done: Promise.resolve({ exitCode: 0, signal: null }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 10, marginSec: 0 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
      osMonitorIntervalMs: 500,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    // Timeout `/s` -> enters `uncertain` with surviving handle + firedTimer (15000ms) + monitor (500ms)
    const tSched = h.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tSched)
    tSched.cleared = true
    tSched.fn()
    await flushMicrotasks()

    // Fire the `firedTimer` while `/s` is STILL alive -> must NOT transition to `fired` or stop the monitor!
    const tFired = h.timers.find((t) => !t.cleared && t.ms > 1000)
    assert.ok(tFired)
    tFired.cleared = true
    tFired.fn()
    await flushMicrotasks()
    const stMid = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stMid.state, 'countdown', 'AW-02: must stay in countdown while surviving /s has not exited')
    assert.ok(h.timers.some((t) => !t.cleared && t.ms === 500), 'AW-02: OS readiness monitor must remain active')

    // Now surviving `/s` finally submits and exits 0 -> ambiguous late schedule MUST be auto-aborted via `/a` and preserve lastSkip (AW-02, AW-15)!
    schedDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks(24)
    assert.strictEqual(abortCalls, 1, 'AW-02: late scheduling success after timeout must auto-abort ambiguous schedule')
    const stAfter = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stAfter.osScheduleState, 'none')
    assert.strictEqual(stAfter.state, 'idle')
    assert.strictEqual(stAfter.mode, 'shutdown', 'auto-abort of ambiguous schedule keeps mode armed')
    assert.ok(stAfter.lastSkip && stAfter.lastSkip.reason.includes('延迟完成'), 'AW-15: unsolicited late-success cancellation must preserve skip reason in /state')
    await dispose()
  }

  // 7ae. Codex review AW-11: Surviving `/s` completes mid-abort after original deadline expired, and `/a` fails ->
  //      must refresh deadline, stay in `countdown`, and keep OS readiness monitor active!
  {
    let clock = 1_700_000_000_000
    const rootA = { id: 'root-aw11', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const schedDone = deferred()
    const abortDone = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) return { done: schedDone.promise, kill() { return false } }
        abortCalls += 1
        if (abortCalls === 1) return { done: abortDone.promise }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 10, marginSec: 0 }, {
      platform: 'win32',
      now: () => clock,
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
      osMonitorIntervalMs: 500,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    const tSched = h.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tSched)
    tSched.cleared = true
    tSched.fn()
    await flushMicrotasks()

    // Advance wall clock PAST the original 10s deadline while `/s` is still alive
    clock += 20_000
    const cancelP = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    assert.strictEqual(abortCalls, 1)

    // Surviving `/s` submits & exits 0 mid-abort, THEN `/a` fails (exitCode 5)!
    schedDone.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    abortDone.resolve({ exitCode: 5, signal: null, stderr: 'access denied' })
    const cancelRes = await withTimeout(cancelP, 2000, 'AW-11 failed abort')
    assert.strictEqual(cancelRes.status, 500)

    const stFail = cancelRes.json()
    assert.strictEqual(stFail.osScheduleState, 'scheduled')
    assert.strictEqual(stFail.state, 'countdown', 'AW-11: must stay in countdown, not fired')
    assert.strictEqual(stFail.deadline, clock + 10_000, 'AW-11: expired original deadline must be refreshed on mid-abort late success')
    // Must have an active 500ms monitor AND firedTimer with full 15000ms (NOT 1000ms!)
    assert.ok(h.timers.some((t) => !t.cleared && t.ms === 500), 'AW-11: OS readiness monitor must stay active')
    assert.ok(h.timers.some((t) => !t.cleared && t.ms === 15_000), 'AW-11: firedTimer must not expire in 1s against refreshed deadline')
    assert.strictEqual(h.timers.some((t) => !t.cleared && t.ms === 1000), false, 'AW-11: must not schedule 1s expired firedTimer')

    // Queued inbox work triggers monitor retry -> second `/a` succeeds & honors disarm!
    rootA.inbox.nextTurn.push({ text: 'new work after failed abort' })
    const mon = h.timers.find((t) => !t.cleared && t.ms === 500)
    mon.cleared = true
    mon.fn()
    await flushMicrotasks(24)
    assert.strictEqual(abortCalls, 2)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().mode, 'off')
    await dispose()

    // AW-11 Part B (before original deadline): `/s` submits at t=9s (< 10s deadline) while `/a` fails ->
    // deadline must extend to t=19s (firedTimer=15s from t=9s -> t=24s), so inbox work at t=16s still triggers `/a`!
    let clockB = 1_700_000_000_000
    const rootB = { id: 'root-aw11b', status: 'running', inbox: { nextTurn: [], nextStep: [] } }
    const schedDoneB = deferred()
    const abortDoneB = deferred()
    let abortCallsB = 0
    const hB = createHarness({
      agents: [rootB],
      spawn(spec) {
        if (spec.argv.includes('/s')) return { done: schedDoneB.promise, kill() { return false } }
        abortCallsB += 1
        if (abortCallsB === 1) return { done: abortDoneB.promise }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const disposeB = hB.apply({ countdownSec: 10, marginSec: 0 }, {
      platform: 'win32',
      now: () => clockB,
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
      osMonitorIntervalMs: 500,
    })

    await hB.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootB.status = 'idle'
    hB.emit('agent/status', { agent: rootB, status: 'idle' })
    await flushMicrotasks()

    const tSchedB = hB.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tSchedB)
    tSchedB.cleared = true
    tSchedB.fn()
    await flushMicrotasks()

    // Advance to t=9s (BEFORE original 10s deadline!)
    clockB += 9_000
    const cancelBP = hB.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()
    assert.strictEqual(abortCallsB, 1)

    // Surviving `/s` submits at t=9s while `/a` fails immediately afterward at t=9s
    schedDoneB.resolve({ exitCode: 0, signal: null })
    await flushMicrotasks()
    abortDoneB.resolve({ exitCode: 5, signal: null, stderr: 'access denied' })
    const cancelBRes = await withTimeout(cancelBP, 2000, 'AW-11b failed abort before original deadline')
    assert.strictEqual(cancelBRes.status, 500)

    const stFailB = cancelBRes.json()
    assert.strictEqual(stFailB.state, 'countdown')
    assert.strictEqual(stFailB.deadline, clockB + 10_000, 'AW-11b: deadline must extend to full 10s from t=9s process exit (t=19s)')
    const firedTimerB = hB.timers.find((t) => !t.cleared && t.ms === 15_000)
    assert.ok(firedTimerB, 'AW-11b: firedTimer must be 15s from t=9s (t=24s), NOT 6s against stale t=10s deadline')

    // Advance to t=16s (past the old t=15s fired window!) -> monitor is STILL active and cancels on queued inbox work!
    clockB += 7_000
    rootB.inbox.nextTurn.push({ text: 'queued at t=16s' })
    const monB = hB.timers.find((t) => !t.cleared && t.ms === 500)
    assert.ok(monB, 'AW-11b: monitor must still be active at t=16s')
    monB.cleared = true
    monB.fn()
    await flushMicrotasks(24)
    assert.strictEqual(abortCallsB, 2, 'AW-11b: inbox work at t=16s must trigger another /a')
    assert.strictEqual((await hB.callRoute('/api/dsh-afterwork/state')).json().mode, 'off')
    await disposeB()
  }

  // 7af. Codex review AW-12: Unsolicited abnormal exit of surviving `/s` after firedTimer expired MUST reconcile via post-exit `/a`
  {
    const rootA = { id: 'root-aw12', status: 'running' }
    const schedDone = deferred()
    let abortCalls = 0
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) return { done: schedDone.promise, kill() { return false } }
        if (spec.argv.includes('/a')) {
          abortCalls += 1
          return { done: Promise.resolve({ exitCode: 1116, signal: null, stderr: 'No shutdown in progress' }) }
        }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 10, marginSec: 0 }, {
      platform: 'win32',
      osCommandTimeoutMs: 100,
      osKillConfirmMs: 50,
    })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    const tSched = h.timers.find((t) => !t.cleared && t.ms === 100)
    assert.ok(tSched)
    tSched.cleared = true
    tSched.fn()
    await flushMicrotasks()

    // Fired timer expires while `/s` is still alive
    const tFired = h.timers.find((t) => !t.cleared && t.ms > 1000)
    assert.ok(tFired)
    tFired.cleared = true
    tFired.fn()
    await flushMicrotasks()

    // Now `/s` exits abnormally with no prior manual cancel -> MUST run post-exit `/a` and reconcile out of `uncertain`!
    schedDone.resolve({ exitCode: null, signal: 'SIGTERM' })
    await flushMicrotasks(24)
    assert.strictEqual(abortCalls, 1, 'AW-12: abnormal exit of surviving /s must trigger post-exit /a reconciliation')
    const stAfter = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stAfter.osScheduleState, 'none')
    assert.strictEqual(stAfter.state, 'idle')
    assert.strictEqual(stAfter.mode, 'shutdown')
    assert.ok(stAfter.lastSkip && stAfter.lastSkip.reason.includes('异常退出'), 'AW-12/AW-15: reconciliation notice must be preserved in lastSkip')
    await dispose()
  }

  // 7ab. Codex review AW-04: Earlier `/arm` streaming its body MUST NOT override a later `/disarm` or `/cancel`
  {
    const rootA = { id: 'root-aw04', status: 'idle' }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 20 }, { platform: 'win32' })

    const armRoute = h.routes.get('/api/dsh-afterwork/arm')
    const armReq = new EventEmitter()
    armReq.method = 'POST'
    armReq.headers = {}
    let armStatus = 0
    let armChunks = []
    const armRes = {
      writeHead(s) { armStatus = s },
      end(d) { if (d !== undefined) armChunks.push(Buffer.from(String(d))) },
    }

    // Start `/arm` route BEFORE ending its body stream (reserves arrivalSeq first!)
    const armPromise = Promise.resolve(armRoute.handler(armReq, armRes))
    armReq.emit('data', Buffer.from('{"mode":"sh'))

    // Meanwhile, a later `/disarm` arrives and completes!
    const disarmRes = await h.callRoute('/api/dsh-afterwork/disarm', { method: 'POST' })
    assert.strictEqual(disarmRes.status, 200)
    assert.strictEqual(disarmRes.json().mode, 'off')

    // Now the earlier `/arm` finishes streaming its body -> MUST yield to the later `/disarm`!
    armReq.emit('data', Buffer.from('utdown"}'))
    armReq.emit('end')
    await armPromise
    assert.strictEqual(armStatus, 200)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().mode, 'off', 'AW-04: earlier /arm must not override later /disarm')
    await dispose()
  }

  // 7ac. Codex review AW-06: Explicit `trustedOrigins` allows configured non-loopback public Origin while rejecting others
  {
    const rootA = { id: 'root-aw06', status: 'idle' }
    const h = createHarness({ agents: [rootA] })
    const dispose = h.apply({ countdownSec: 20, trustedOrigins: ['https://dsh.example.com/'] }, { platform: 'win32' })

    const okProxy = await h.callRoute('/api/dsh-afterwork/arm', {
      method: 'POST',
      headers: { origin: 'https://dsh.example.com' },
      body: { mode: 'lock' },
    })
    assert.strictEqual(okProxy.status, 200, 'AW-06: configured trustedOrigins entry must be allowed')
    const badScheme = await h.callRoute('/api/dsh-afterwork/disarm', {
      method: 'POST',
      headers: { origin: 'http://dsh.example.com' },
    })
    assert.strictEqual(badScheme.status, 403, 'AW-06: mismatched scheme must remain rejected')
    const badHost = await h.callRoute('/api/dsh-afterwork/disarm', {
      method: 'POST',
      headers: { origin: 'https://evil.example.com' },
    })
    assert.strictEqual(badHost.status, 403, 'AW-06: untrusted host must remain rejected')
    await dispose()
  }

  // 7ad. Codex review AW-07: Local actions (`sleep`/`lock`) have bounded `localResolveTimeoutMs` fallback so unattended execution completes
  {
    const rootA = { id: 'root-aw07', status: 'running' }
    const h = createHarness({
      agents: [rootA],
      resolveExecutable() { return deferred().promise }, // hangs forever
    })
    const dispose = h.apply({ countdownSec: 15 }, { platform: 'win32', localResolveTimeoutMs: 250 })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'sleep' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true) // countdown expires -> starts resolveExecutable('powershell')
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0)

    // Flush localResolveTimeoutMs (250ms) -> falls back to bare 'powershell' and executes unattended sleep!
    const resolveTimer = h.timers.find((t) => !t.cleared && t.ms === 250)
    assert.ok(resolveTimer, 'AW-07: local action must schedule bounded resolveTimeoutMs')
    resolveTimer.cleared = true
    resolveTimer.fn()
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1, 'AW-07: local action must spawn via bare fallback after resolver timeout')
    assert.strictEqual(h.spawned[0].argv[0], 'powershell')
    await dispose()
  }

  // 7z. Codex review T3: Pre-timeout abnormal scheduling exit (signal or `handle.done` rejection) MUST stay uncertain & run `/a`
  for (const preTimeoutKind of ['signal', 'reject']) {
    const rootA = { id: `root-t3-${preTimeoutKind}`, status: 'running' }
    const schedDone = deferred()
    const h = createHarness({
      agents: [rootA],
      spawn(spec) {
        if (spec.argv.includes('/s')) return { done: schedDone.promise }
        return { done: Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({ countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()

    const cancelP = h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    await flushMicrotasks()

    // Settle `/s` abnormally BEFORE any timeout fires!
    if (preTimeoutKind === 'signal') schedDone.resolve({ exitCode: null, signal: 'SIGTERM' })
    else schedDone.reject(new Error('host interrupted scheduling process'))

    const cancelRes = await withTimeout(cancelP, 2000, `T3 cancel (${preTimeoutKind})`)
    assert.strictEqual(cancelRes.status, 200)
    assert.strictEqual(h.spawned.length, 2, `T3 (${preTimeoutKind}): must run shutdown /a before reporting cancellation`)
    assert.deepStrictEqual(h.spawned[1].argv, ['shutdown.exe', '/a'])
    assert.strictEqual(cancelRes.json().osScheduleState, 'none')
    assert.strictEqual(cancelRes.json().mode, 'off')
    await dispose()
  }

  // 8. UI DOM regression tests (sidebar selection, replacement, keyboard nav, cancel error, teardown)
  {
    let stateResponse = {
      ok: true,
      status: 200,
      json: async () => ({
        armed: false,
        mode: 'off',
        countdownMode: null,
        state: 'idle',
        osScheduleState: 'none',
        deadline: 0,
        countdownSec: 60,
        onlyOnSuccess: true,
        agentsAvailable: true,
        activeCount: 1,
        rootCount: 1,
        erroredCount: 0,
        lastSkip: null,
        lastError: null,
      }),
    }
    let cancelResponse = {
      ok: false,
      status: 500,
      json: async () => ({
        ok: false,
        error: 'shutdown /a denied',
        armed: true,
        mode: 'shutdown',
        countdownMode: 'shutdown',
        state: 'countdown',
        osScheduleState: 'scheduled',
        deadline: Date.now() + 30000,
        countdownSec: 60,
        onlyOnSuccess: true,
        agentsAvailable: true,
        activeCount: 0,
        rootCount: 1,
        erroredCount: 0,
      }),
    }

    const armRequests = []
    const dom = createMockDom(async (url, init) => {
      if (url.endsWith('/state')) return stateResponse
      if (url.endsWith('/cancel') && init && init.method === 'POST') return cancelResponse
      if (url.endsWith('/arm') && init && init.method === 'POST') {
        const parsed = init.body ? JSON.parse(init.body) : {}
        armRequests.push(parsed)
        const nextMode = parsed.mode || 'shutdown'
        const armedState = {
          armed: true,
          mode: nextMode,
          countdownMode: null,
          state: 'idle',
          osScheduleState: 'none',
          localExecState: 'none',
          deadline: 0,
          countdownSec: 60,
          onlyOnSuccess: true,
          agentsAvailable: true,
          activeCount: 1,
          rootCount: 1,
          erroredCount: 0,
          lastSkip: null,
          lastError: null,
        }
        stateResponse = { ok: true, status: 200, json: async () => armedState }
        return { ok: true, status: 200, json: async () => Object.assign({ ok: true }, armedState) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    })

    const { document: doc, window: win } = dom

    // Build an UNRELATED header <nav> with a menu button BEFORE the sidebar in document order!
    const header = doc.createElement('header')
    const headerNav = doc.createElement('nav')
    const headerMenuBtn = doc.createElement('button')
    headerMenuBtn.setAttribute('aria-haspopup', 'menu')
    headerMenuBtn.textContent = 'Top Menu'
    headerNav.appendChild(headerMenuBtn)
    header.appendChild(headerNav)
    doc.body.appendChild(header)

    // Build the actual DSH sidebar scrollport with panel-list <nav> + workspaces sibling
    function createSidebar(panelRowClass) {
      const scrollport = doc.createElement('div')
      scrollport.setAttribute('data-sidebar-scrollport', '')
      const nav = doc.createElement('nav')
      const row1 = doc.createElement('div')
      const btn1 = doc.createElement('button')
      if (panelRowClass) btn1.className = panelRowClass
      btn1.textContent = '自动化任务'
      row1.appendChild(btn1)
      const moreAnchor = doc.createElement('div')
      const moreBtn = doc.createElement('button')
      if (panelRowClass) moreBtn.className = panelRowClass
      moreBtn.setAttribute('aria-haspopup', 'menu')
      moreBtn.textContent = '更多'
      moreAnchor.appendChild(moreBtn)
      nav.appendChild(row1)
      nav.appendChild(moreAnchor)

      const wsRegion = doc.createElement('div')
      const wsSlot = doc.createElement('div')
      wsSlot.setAttribute('data-slot', 'sidebar.workspaces')
      wsRegion.appendChild(wsSlot)

      scrollport.appendChild(nav)
      scrollport.appendChild(wsRegion)
      return { scrollport, nav, moreAnchor, moreBtn }
    }

    const sb1 = createSidebar('wtg9ga_panelRow')
    doc.body.appendChild(sb1.scrollport)

    const sandbox = {
      window: win,
      document: doc,
      fetch: win.fetch,
      MutationObserver: win.MutationObserver,
      AbortController: win.AbortController,
      console,
      Date,
      Math,
      Object,
      Array,
      String,
      Number,
      Boolean,
      Set,
      Map,
    }
    vm.runInNewContext(uiSource, sandbox, { filename: 'ui.js', timeout: 2000 })
    await flushMicrotasks()

    // Entry MUST NOT be attached to headerNav; MUST be directly before moreAnchor in sidebar nav!
    assert.strictEqual(headerNav.querySelector('[data-dsh-aw-entry]'), null, 'must ignore unrelated header nav')
    const entry = sb1.nav.querySelector('[data-dsh-aw-entry]')
    assert.ok(entry, 'entry should mount into sidebar nav')
    assert.strictEqual(entry.nextElementSibling, sb1.moreAnchor, 'entry must sit directly above More')
    assert.strictEqual(sb1.nav.querySelector('button[aria-haspopup="menu"]'), sb1.moreBtn, 'DSH native More selector must stay unique')

    // Keyboard navigation: open menu -> focuses active item -> ArrowDown moves focus -> Escape restores trigger focus
    const trigger = entry.querySelector('.dsh-aw-trigger')
    assert.strictEqual(entry.querySelector('.dsh-aw-chevron'), null, 'trigger should not render a dropdown chevron')
    assert.ok(trigger.classList.contains('wtg9ga_panelRow'), 'trigger should mirror native More panelRow class')
    assert.strictEqual(trigger.style.fontSize, '', 'native class mirroring should not stamp stale inline fontSize')
    assert.strictEqual(trigger.style.fontWeight, '', 'native class mirroring should not stamp stale inline fontWeight')
    assert.strictEqual(trigger.style.lineHeight, '', 'native class mirroring should not stamp stale inline lineHeight')
    const injectedCss = doc.getElementById('dsh-aw-styles').textContent
    assert.match(injectedCss, /:where\(\.dsh-aw-trigger\)\s*\{/, 'fallback trigger CSS should use zero-specificity :where()')
    assert.match(injectedCss, /\.dsh-aw-glyph\s*\{[^}]*color:currentColor/, 'sidebar glyph should inherit primary ink like native More')
    assert.match(injectedCss, /font-family:var\(--dsw-font-family,/, 'menu and toast should consume --dsw-font-family')
    // L1: collapsed trigger rule must NOT be wrapped in :where() so mirrored row class cannot override 36x36 centering
    assert.ok(!/:where\(\.dsh-aw-entry\.dsh-aw-collapsed\s+\.dsh-aw-trigger\)/.test(injectedCss), 'collapsed trigger geometry must not be zero-specificity')
    assert.match(injectedCss, /\.dsh-aw-entry\.dsh-aw-collapsed\s+\.dsh-aw-trigger\s*\{[^}]*width:36px[^}]*justify-content:center/, 'collapsed trigger should enforce 36px centered geometry')
    // M4: menu must bound max-height and allow vertical scrolling
    assert.match(injectedCss, /\.dsh-aw-menu\s*\{[^}]*max-height:calc\(100vh - 24px\)[^}]*overflow-y:auto/, 'menu must bound max-height and scroll in short viewports')
    // L2: menu items and toggle must render an independent focus-visible ring (distinct even on .active items)
    assert.match(injectedCss, /\.dsh-aw-item:focus-visible\s*\{[^}]*outline:var\(--dsw-focus-ring-width,/, 'active & inactive menu items should have independent focus-visible ring')
    assert.match(injectedCss, /\.dsh-aw-toggle:focus-visible\s*\{[^}]*outline:var\(--dsw-focus-ring-width,/, 'toggle item should have independent focus-visible ring')

    // Low-height viewport menu positioning (M4) & dynamic resize from short to tall (L1)
    win.innerHeight = 260
    trigger.dispatchEvent({ type: 'click' })
    const menu = doc.querySelector('.dsh-aw-menu')
    assert.ok(menu.classList.contains('open'))
    assert.strictEqual(menu.style.maxHeight, '236px', 'menu maxHeight should clamp to viewport height minus 24px')
    assert.strictEqual(menu.style.top, '12px', 'menu should clamp top inside short viewport')

    // Simulate dynamic layout: offsetHeight respects inline maxHeight (natural height 360px)
    Object.defineProperty(menu, 'offsetHeight', {
      configurable: true,
      get() {
        const mh = parseInt(this.style.maxHeight, 10)
        return Number.isFinite(mh) ? Math.min(360, mh) : 360
      },
    })
    trigger.rect = { left: 10, top: 200, right: 220, bottom: 234, width: 210, height: 34 }
    win.innerHeight = 500
    for (const fn of [...(dom.winListeners.get('resize') || [])]) fn()
    assert.strictEqual(menu.style.maxHeight, '476px', 'resize should update maxHeight before measuring offsetHeight')
    assert.ok(parseInt(menu.style.top, 10) + 360 <= 500 - 12, 'repositioned menu must fit inside expanded viewport without overflowing bottom')
    delete menu.offsetHeight
    trigger.rect = { left: 10, top: 100, right: 220, bottom: 134, width: 210, height: 34 }
    win.innerHeight = 800

    const sleepMenuItem = menu.querySelector('.dsh-aw-item[data-mode="sleep"]')
    assert.ok(sleepMenuItem, 'menu should include sleep option')
    assert.ok(sleepMenuItem.textContent.includes('完成后睡眠'))
    assert.ok(sleepMenuItem.querySelector('svg'), 'sleep option should render an icon')
    assert.strictEqual(doc.activeElement.getAttribute('data-mode'), 'off', 'opening menu should focus active radio item')
    menu.dispatchEvent({ type: 'keydown', key: 'ArrowDown' })
    assert.strictEqual(doc.activeElement.getAttribute('data-dsh-aw-only-success'), '1', 'ArrowDown should move to next menu item')
    assert.ok(doc.activeElement.scrolledIntoView >= 1, 'keyboard focus should scroll item into view')

    // Selecting sleep submits POST /arm { mode: "sleep" } and updates UI
    sleepMenuItem.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    assert.deepStrictEqual(armRequests, [{ mode: 'sleep' }])
    assert.ok(!menu.classList.contains('open'), 'selecting a mode should close the menu')
    assert.strictEqual(trigger.querySelector('.dsh-aw-title').textContent, '完成后睡眠')
    assert.ok(trigger.classList.contains('dsh-aw-armed'))

    // Re-open and verify Escape restores trigger focus
    trigger.dispatchEvent({ type: 'click' })
    assert.ok(menu.classList.contains('open'))
    assert.strictEqual(doc.activeElement, sleepMenuItem, 're-opening menu should focus active sleep item')
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' })
    assert.ok(!menu.classList.contains('open'))
    assert.strictEqual(doc.activeElement, trigger, 'Escape should restore focus to trigger')

    // M3: In-place class mutation on native More button updates mirrored class and filters transient state classes
    sb1.moreBtn.className = 'changed_panelRow is-open active wtg9ga_selected'
    dom.triggerAttributeMutations(sb1.moreBtn)
    assert.ok(!trigger.classList.contains('wtg9ga_panelRow'), 'old class should be removed on in-place mutation')
    assert.ok(trigger.classList.contains('changed_panelRow'), 'new layout class should be mirrored on in-place mutation')
    assert.ok(!trigger.classList.contains('is-open') && !trigger.classList.contains('active') && !trigger.classList.contains('wtg9ga_selected'), 'transient state classes must not be mirrored')

    // M3: Replacing button inside the same anchor wrapper syncs classes and re-binds observer
    sb1.moreAnchor.removeChild(sb1.moreBtn)
    const replacedMoreBtn = doc.createElement('button')
    replacedMoreBtn.className = 'anchorSwap_panelRow'
    replacedMoreBtn.setAttribute('aria-haspopup', 'menu')
    replacedMoreBtn.textContent = '更多'
    sb1.moreAnchor.appendChild(replacedMoreBtn)
    dom.triggerMutations()
    assert.ok(!trigger.classList.contains('changed_panelRow'))
    assert.ok(trigger.classList.contains('anchorSwap_panelRow'), 'button swap inside same anchor should sync classes')

    // L1: Collapsed rail toggles dsh-aw-collapsed class
    sb1.nav.rect = { left: 0, top: 0, right: 56, bottom: 500, width: 56, height: 500 }
    replacedMoreBtn.className = 'anchorSwap_panelRow collapsedSync_row'
    dom.triggerAttributeMutations(replacedMoreBtn)
    assert.ok(entry.classList.contains('dsh-aw-collapsed'), 'narrow sidebar nav should activate collapsed mode')
    sb1.nav.rect = { left: 0, top: 0, right: 240, bottom: 500, width: 240, height: 500 }

    // Simulate sidebar replacement by React -> observer re-attaches directly above new More anchor & updates mirrored classes
    doc.body.removeChild(sb1.scrollport)
    const sb2 = createSidebar('nextHash_panelRow')
    doc.body.appendChild(sb2.scrollport)
    dom.triggerMutations()
    dom.flushTimeouts()
    const reattached = sb2.nav.querySelector('[data-dsh-aw-entry]')
    assert.ok(reattached, 'entry should re-attach when sidebar nav is replaced')
    assert.strictEqual(reattached.nextElementSibling, sb2.moreAnchor)
    assert.ok(!trigger.classList.contains('anchorSwap_panelRow'), 'stale mirrored class should be removed on re-attach')
    assert.ok(trigger.classList.contains('nextHash_panelRow'), 'new native class should be mirrored on re-attach')

    // When a host More button has no classes, fall back to computed-style geometry sync
    doc.body.removeChild(sb2.scrollport)
    const sbFallback = createSidebar('')
    doc.body.appendChild(sbFallback.scrollport)
    dom.triggerMutations()
    dom.flushTimeouts()
    assert.ok(!trigger.classList.contains('nextHash_panelRow'), 'removed native class should clear mirrored classes')
    assert.strictEqual(trigger.style.fontSize, '14px', 'classless host button should fall back to computed-style fontSize')
    // Restore sb2 for the remaining assertions
    doc.body.removeChild(sbFallback.scrollport)
    doc.body.appendChild(sb2.scrollport)
    dom.triggerMutations()
    dom.flushTimeouts()
    assert.ok(trigger.classList.contains('nextHash_panelRow'))
    assert.strictEqual(trigger.style.fontSize, '', 'switching back to native class should clear fallback inline styles')

    // Failed cancel surfaces visible error & keeps countdown retry button
    const bannerCancel = doc.querySelector('.dsh-aw-toast.danger .dsh-aw-cancel-btn')
    bannerCancel.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    const bannerErr = doc.querySelector('.dsh-aw-toast-err')
    assert.ok(bannerErr.classList.contains('show'), 'failed cancel must show error banner')
    assert.ok(bannerErr.textContent.includes('shutdown /a denied'))
    assert.strictEqual(bannerCancel.style.display, 'inline-block')

    // 404 during active countdown/scheduled shutdown MUST NOT auto-teardown; shows warning instead
    stateResponse = { ok: false, status: 404, json: async () => null }
    dom.runIntervals(); await flushMicrotasks()
    dom.runIntervals(); await flushMicrotasks()
    dom.runIntervals(); await flushMicrotasks()
    assert.strictEqual(win.__dshAfterworkLoaded, true, 'must not auto-teardown while OS shutdown is scheduled')
    assert.ok(sb2.nav.querySelector('[data-dsh-aw-entry]'), 'entry should remain mounted during risky 404')

    // M2: Sleep countdown cancel failure & polling failure must NOT tell user to run `shutdown /a`,
    //     and 3 consecutive 404s during sleep countdown SHOULD auto-teardown cleanly
    const sleepCountdownState = {
      armed: true,
      mode: 'sleep',
      countdownMode: 'sleep',
      state: 'countdown',
      osScheduleState: 'none',
      localExecState: 'none',
      deadline: Date.now() + 30000,
      countdownSec: 60,
      onlyOnSuccess: true,
      agentsAvailable: true,
      activeCount: 0,
      rootCount: 1,
      erroredCount: 0,
    }
    stateResponse = { ok: true, status: 200, json: async () => sleepCountdownState }
    dom.runIntervals(); await flushMicrotasks()

    cancelResponse = {
      ok: false,
      status: 500,
      json: async () => Object.assign({ ok: false, error: 'bridge offline' }, sleepCountdownState),
    }
    bannerCancel.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    assert.ok(bannerErr.classList.contains('show'))
    assert.ok(!bannerErr.textContent.includes('shutdown /a'), 'sleep cancel error must not suggest shutdown /a')
    assert.ok(bannerErr.textContent.includes('bridge offline'))

    // Clear cancel error via fresh poll, then simulate 2 polling failures -> warning must NOT suggest shutdown /a
    cancelResponse = {
      ok: true,
      status: 200,
      json: async () => Object.assign({ ok: true }, sleepCountdownState),
    }
    bannerCancel.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    stateResponse = { ok: false, status: 503, json: async () => null }
    dom.runIntervals(); await flushMicrotasks()
    dom.runIntervals(); await flushMicrotasks()
    assert.ok(bannerErr.classList.contains('show'))
    assert.ok(!bannerErr.textContent.includes('shutdown /a'), 'sleep poll warning must not suggest shutdown /a')
    assert.ok(bannerErr.textContent.includes('本地倒计时'))

    // 3 consecutive 404s during local sleep countdown (no OS schedule) -> auto-teardown cleanly
    stateResponse = { ok: false, status: 404, json: async () => null }
    dom.runIntervals(); await flushMicrotasks()
    dom.runIntervals(); await flushMicrotasks()
    dom.runIntervals(); await flushMicrotasks()
    assert.strictEqual(win.__dshAfterworkLoaded, false, '404 auto-teardown should reset load guard for local sleep countdown')
    assert.strictEqual(sb2.nav.querySelector('[data-dsh-aw-entry]'), null, 'teardown should remove entry')
    assert.strictEqual(dom.intervals.size, 0, 'teardown should clear polling interval')
    // Calling teardown a second time is idempotent
    win.__dshAfterworkTeardown()
  }

  // 9. Codex review M2, M3, L1, L2: UI stale poll ordering, hung fetch timeout + teardown abort, toast stack & a11y
  {
    let pendingStateDef = null
    let stateCalls = 0
    let lastStateSignal = null
    let pendingCancelDef = null
    let cancelSignals = []

    const dom = createMockDom((url, init) => {
      if (url === '/api/dsh-afterwork/state') {
        stateCalls += 1
        lastStateSignal = init && init.signal ? init.signal : null
        pendingStateDef = deferred()
        return pendingStateDef.promise
      }
      if (url === '/api/dsh-afterwork/cancel') {
        if (init && init.signal) cancelSignals.push(init.signal)
        pendingCancelDef = deferred()
        return pendingCancelDef.promise
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
    })
    const { window: win, document: doc } = dom

    const scrollport = doc.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    const nav = doc.createElement('nav')
    const moreAnchor = doc.createElement('div')
    const moreBtn = doc.createElement('button')
    moreBtn.className = 'wtg9ga_panelRow'
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.textContent = '更多'
    moreAnchor.appendChild(moreBtn)
    nav.appendChild(moreAnchor)
    const wsSlot = doc.createElement('div')
    wsSlot.setAttribute('data-slot', 'sidebar.workspaces')
    scrollport.appendChild(nav)
    scrollport.appendChild(wsSlot)
    doc.body.appendChild(scrollport)

    const sandbox = {
      window: win,
      document: doc,
      fetch: win.fetch,
      MutationObserver: win.MutationObserver,
      AbortController: win.AbortController,
      console,
      Date,
      Math,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      JSON,
      Promise,
      Error,
    }
    vm.runInNewContext(uiSource, sandbox, { filename: 'ui.js' })

    // L1: bannerEl and noteEl are stacked inside a shared .dsh-aw-toast-stack with banner prioritized first
    const toastStack = doc.querySelector('.dsh-aw-toast-stack')
    assert.ok(toastStack, 'shared toast stack container must exist')
    const banner = toastStack.children[0]
    const note = toastStack.children[1]
    assert.ok(banner && banner.classList.contains('danger'), 'countdown banner must be first in toast stack')
    assert.ok(note && note.classList.contains('warn'), 'secondary notice must be stacked below countdown banner')

    // L2: banner uses role="region" (not repeating role="alert"), dedicated sr-only alert handles announcements
    assert.strictEqual(banner.getAttribute('role'), 'region')
    const srAlert = doc.querySelector('.dsh-aw-sr-only')
    assert.ok(srAlert && srAlert.getAttribute('role') === 'alert', 'dedicated assertive live region must exist')
    const trigger = doc.querySelector('.dsh-aw-trigger')
    assert.ok(trigger.getAttribute('aria-label').includes('未开启'), 'trigger aria-label must reflect idle/off state')

    // Initial poll is in flight -> resolve it with an active shutdown countdown
    assert.strictEqual(stateCalls, 1)
    const countdownPayload = {
      armed: true,
      mode: 'shutdown',
      countdownMode: 'shutdown',
      state: 'countdown',
      osScheduleState: 'scheduled',
      localExecState: 'none',
      deadline: Date.now() + 35000,
      countdownSec: 60,
      onlyOnSuccess: true,
      agentsAvailable: true,
      activeCount: 0,
      rootCount: 1,
      erroredCount: 0,
    }
    pendingStateDef.resolve({ ok: true, status: 200, json: async () => countdownPayload })
    await flushMicrotasks()
    assert.ok(trigger.getAttribute('aria-label').includes('关机'), 'trigger aria-label must update for countdown')
    assert.ok(srAlert.textContent.includes('关机'), 'entering countdown must announce once via srAlert')

    // M2: Start a slow poll, then click Cancel (control op completes first) -> late stale poll MUST NOT restore countdown!
    dom.runIntervals()
    assert.strictEqual(stateCalls, 2)
    const stalePollDef = pendingStateDef
    const stalePollSignal = lastStateSignal

    const cancelBtn = doc.querySelector('.dsh-aw-toast.danger .dsh-aw-cancel-btn')
    cancelBtn.dispatchEvent({ type: 'click' })
    assert.strictEqual(stalePollSignal.aborted, true, 'starting a control op should abort in-flight poll')

    // Even if a fetch implementation ignores AbortSignal and still resolves the stale countdown payload later:
    pendingCancelDef.resolve({
      ok: true,
      status: 200,
      json: async () => Object.assign({}, countdownPayload, {
        ok: true,
        armed: false,
        mode: 'off',
        countdownMode: null,
        state: 'idle',
        osScheduleState: 'none',
        deadline: 0,
      }),
    })
    await flushMicrotasks()
    assert.ok(!banner.classList.contains('show'), 'banner must hide after cancel succeeds')
    assert.ok(trigger.getAttribute('aria-label').includes('未开启'))

    stalePollDef.resolve({ ok: true, status: 200, json: async () => countdownPayload })
    await flushMicrotasks()
    assert.ok(!banner.classList.contains('show'), 'stale poll response must NOT restore cancelled countdown')

    // M3: Hung GET /state prevents overlapping polls, times out cleanly, increments pollFailureCount, and aborts on teardown
    // First put UI back into countdown via a normal poll
    dom.runIntervals()
    assert.strictEqual(stateCalls, 3)
    pendingStateDef.resolve({ ok: true, status: 200, json: async () => countdownPayload })
    await flushMicrotasks()

    // Start a hung poll (never resolves) -> next interval tick must NOT start an overlapping poll
    dom.runIntervals()
    assert.strictEqual(stateCalls, 4)
    const hungSignal1 = lastStateSignal
    dom.runIntervals()
    assert.strictEqual(stateCalls, 4, 'must not start overlapping poll while previous poll is in flight')

    // Flush the poll timeout -> aborts hung fetch #1 and increments failure count (1)
    dom.flushTimeouts()
    await flushMicrotasks()
    assert.strictEqual(hungSignal1.aborted, true, 'poll timeout must abort hung fetch')

    // Second hung poll -> timeout increments failure count to 2 -> surfaces connection-lost warning!
    dom.runIntervals()
    assert.strictEqual(stateCalls, 5)
    dom.flushTimeouts()
    await flushMicrotasks()
    const bannerErr = doc.querySelector('.dsh-aw-toast-err')
    assert.ok(bannerErr.classList.contains('show'), 'two timed-out polls must surface connection-lost error')
    assert.ok(bannerErr.textContent.includes('shutdown /a'))

    // Start one more hung poll and call teardown() -> must abort active AbortController cleanly
    dom.runIntervals()
    assert.strictEqual(stateCalls, 6)
    const teardownSignal = lastStateSignal
    win.__dshAfterworkTeardown()
    assert.strictEqual(teardownSignal.aborted, true, 'teardown must abort in-flight requests')
    assert.strictEqual(doc.querySelector('.dsh-aw-toast-stack'), null, 'teardown must remove toast stack')
    assert.strictEqual(doc.querySelector('.dsh-aw-sr-only'), null, 'teardown must remove sr live region')
  }

  // 9b. Codex review R5: Stalled response body (headers ok, `res.json()` never resolves) stays inside timeout & teardown abort
  {
    let stateCalls = 0
    let lastStateSignal = null
    let lastCancelSignal = null
    let stateMode = 'normal' // 'normal' | 'hung-body'
    const countdownPayload = {
      armed: true,
      mode: 'shutdown',
      countdownMode: 'shutdown',
      state: 'countdown',
      osScheduleState: 'scheduled',
      localExecState: 'none',
      deadline: Date.now() + 30000,
      countdownSec: 60,
      onlyOnSuccess: true,
      agentsAvailable: true,
      activeCount: 0,
      rootCount: 1,
      erroredCount: 0,
    }

    const dom = createMockDom((url, init) => {
      if (url === '/api/dsh-afterwork/state') {
        stateCalls += 1
        lastStateSignal = init && init.signal ? init.signal : null
        if (stateMode === 'hung-body') {
          return Promise.resolve({ ok: true, status: 200, json: () => deferred().promise })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => countdownPayload })
      }
      if (url === '/api/dsh-afterwork/cancel') {
        lastCancelSignal = init && init.signal ? init.signal : null
        // Headers succeed immediately, but body `json()` stalls forever!
        return Promise.resolve({ ok: true, status: 200, json: () => deferred().promise })
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
    })
    const { window: win, document: doc } = dom

    const scrollport = doc.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    const nav = doc.createElement('nav')
    const moreAnchor = doc.createElement('div')
    const moreBtn = doc.createElement('button')
    moreBtn.className = 'wtg9ga_panelRow'
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.textContent = '更多'
    moreAnchor.appendChild(moreBtn)
    nav.appendChild(moreAnchor)
    const wsSlot = doc.createElement('div')
    wsSlot.setAttribute('data-slot', 'sidebar.workspaces')
    scrollport.appendChild(nav)
    scrollport.appendChild(wsSlot)
    doc.body.appendChild(scrollport)

    const sandbox = {
      window: win,
      document: doc,
      fetch: win.fetch,
      MutationObserver: win.MutationObserver,
      AbortController: win.AbortController,
      console,
      Date,
      Math,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      JSON,
      Promise,
      Error,
    }
    vm.runInNewContext(uiSource, sandbox, { filename: 'ui.js' })
    await flushMicrotasks()
    assert.strictEqual(stateCalls, 1)

    // Part A (POST body stall): click cancel -> headers ok, json() hangs -> flushing timeout aborts controller & releases polling!
    const cancelBtn = doc.querySelector('.dsh-aw-toast.danger .dsh-aw-cancel-btn')
    cancelBtn.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    assert.ok(lastCancelSignal && lastCancelSignal.aborted === false, 'cancel controller must remain active during json() body read')
    dom.flushTimeouts()
    await flushMicrotasks()
    assert.strictEqual(lastCancelSignal.aborted, true, 'timeout must abort stalled POST json() body')
    const bannerErr = doc.querySelector('.dsh-aw-toast-err')
    assert.ok(bannerErr.classList.contains('show') && bannerErr.textContent.includes('请求超时'), 'stalled POST body must surface timeout error')

    // Polling must resume cleanly now that inflightControlCount was released!
    stateMode = 'hung-body'
    dom.runIntervals()
    await flushMicrotasks()
    assert.strictEqual(stateCalls, 2, 'polling must resume after stalled POST body times out')

    // Part B (GET body stall): headers ok, json() hangs -> overlapping poll must be blocked until body settles/times out, and teardown aborts it!
    dom.runIntervals()
    assert.strictEqual(stateCalls, 2, 'overlapping GET poll must be prevented while previous GET json() body is still stalled')
    assert.strictEqual(lastStateSignal.aborted, false)
    win.__dshAfterworkTeardown()
    assert.strictEqual(lastStateSignal.aborted, true, 'teardown must still abort controller for stalled GET response body')
  }

  // 9c. Codex review AW-08: Obsolete control response must NOT overwrite newer error, close menu, or restore focus
  {
    const armDefs = []
    const idlePayload = {
      armed: false,
      mode: 'off',
      countdownMode: null,
      state: 'idle',
      osScheduleState: 'none',
      localExecState: 'none',
      deadline: 0,
      countdownSec: 60,
      onlyOnSuccess: true,
      agentsAvailable: true,
      activeCount: 0,
      rootCount: 1,
      erroredCount: 0,
    }
    const dom = createMockDom((url) => {
      if (url === '/api/dsh-afterwork/state') {
        return Promise.resolve({ ok: true, status: 200, json: async () => idlePayload })
      }
      if (url === '/api/dsh-afterwork/arm') {
        const d = deferred()
        armDefs.push(d)
        return d.promise
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
    })
    const { window: win, document: doc } = dom
    const scrollport = doc.createElement('div')
    scrollport.setAttribute('data-sidebar-scrollport', '')
    const nav = doc.createElement('nav')
    const moreAnchor = doc.createElement('div')
    const moreBtn = doc.createElement('button')
    moreBtn.className = 'wtg9ga_panelRow'
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.textContent = '更多'
    moreAnchor.appendChild(moreBtn)
    nav.appendChild(moreAnchor)
    const wsSlot = doc.createElement('div')
    wsSlot.setAttribute('data-slot', 'sidebar.workspaces')
    scrollport.appendChild(nav)
    scrollport.appendChild(wsSlot)
    doc.body.appendChild(scrollport)

    const sandbox = {
      window: win,
      document: doc,
      fetch: win.fetch,
      MutationObserver: win.MutationObserver,
      AbortController: win.AbortController,
      console,
      Date,
      Math,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      JSON,
      Promise,
      Error,
    }
    vm.runInNewContext(uiSource, sandbox, { filename: 'ui.js' })
    await flushMicrotasks()

    const trigger = doc.querySelector('.dsh-aw-trigger')
    const menu = doc.querySelector('.dsh-aw-menu')
    const menuErr = doc.querySelector('.dsh-aw-menu-err')
    trigger.dispatchEvent({ type: 'click', stopPropagation() {} })
    assert.ok(menu.classList.contains('open'))

    // Click shutdown (req 1), then click restart (req 2) before req 1 finishes
    const shutdownItem = doc.querySelector('.dsh-aw-item[data-mode="shutdown"]')
    const restartItem = doc.querySelector('.dsh-aw-item[data-mode="restart"]')
    shutdownItem.dispatchEvent({ type: 'click' })
    restartItem.dispatchEvent({ type: 'click' })
    assert.strictEqual(armDefs.length, 2)

    // Newer req 2 fails first with HTTP 409 -> displays error and keeps menu open
    armDefs[1].resolve({
      ok: false,
      status: 409,
      json: async () => Object.assign({}, idlePayload, { ok: false, error: '残留取消进程仍在运行' }),
    })
    await flushMicrotasks()
    assert.ok(menu.classList.contains('open'), 'menu must stay open on failed arm')
    assert.ok(menuErr.classList.contains('show') && menuErr.textContent.includes('残留取消进程仍在运行'))

    // Older req 1 resolves afterward with HTTP 200 -> MUST be ignored (no clearing error, no closing menu!)
    armDefs[0].resolve({
      ok: true,
      status: 200,
      json: async () => Object.assign({}, idlePayload, { ok: true, armed: true, mode: 'shutdown' }),
    })
    await flushMicrotasks()
    assert.ok(menu.classList.contains('open'), 'AW-08: obsolete earlier response must NOT close menu')
    assert.ok(menuErr.classList.contains('show') && menuErr.textContent.includes('残留取消进程仍在运行'), 'AW-08: obsolete response must NOT clear newer error')
    win.__dshAfterworkTeardown()
  }

  // 9. Default onlyOnSuccess is OFF (false) while preserving explicit configured values
  {
    const rootA = { id: 'root-a', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }

    const hDefault = createHarness({ agents: [rootA] })
    const disposeDefault = hDefault.apply({ countdownSec: 30, marginSec: 5 }, { platform: 'win32' })
    assert.strictEqual((await hDefault.callRoute('/api/dsh-afterwork/state')).json().onlyOnSuccess, false, 'onlyOnSuccess should default to false')
    await disposeDefault()

    const hTrue = createHarness({ agents: [rootA] })
    const disposeTrue = hTrue.apply({ countdownSec: 30, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })
    assert.strictEqual((await hTrue.callRoute('/api/dsh-afterwork/state')).json().onlyOnSuccess, true, 'explicit onlyOnSuccess: true must be preserved')
    await disposeTrue()

    const hFalse = createHarness({ agents: [rootA] })
    const disposeFalse = hFalse.apply({ countdownSec: 30, marginSec: 5, onlyOnSuccess: false }, { platform: 'win32' })
    assert.strictEqual((await hFalse.callRoute('/api/dsh-afterwork/state')).json().onlyOnSuccess, false, 'explicit onlyOnSuccess: false must be preserved')
    await disposeFalse()

    // UI initial switch state is OFF before the first /state poll returns,
    // clicking sends { onlyOnSuccess: true }, and a server state with true turns it ON.
    const configBodies = []
    const initialStateDef = deferred()
    const dom = createMockDom(async (url, init) => {
      if (url.endsWith('/state')) return initialStateDef.promise
      if (url.endsWith('/config') && init && init.method === 'POST') {
        configBodies.push(JSON.parse(init.body))
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, onlyOnSuccess: true }),
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    })
    const { document: doc, window: win } = dom
    const sandbox = {
      window: win,
      document: doc,
      fetch: win.fetch,
      MutationObserver: win.MutationObserver,
      ResizeObserver: win.ResizeObserver,
      AbortController: win.AbortController,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Error,
      console,
    }
    vm.runInNewContext(uiSource, sandbox, { filename: 'ui.js' })
    const toggle = doc.querySelector('[data-dsh-aw-only-success]')
    assert.ok(toggle, 'onlyOnSuccess toggle should exist')
    assert.strictEqual(toggle.getAttribute('aria-checked'), 'false', 'toggle should start unchecked before /state resolves')

    toggle.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    assert.deepStrictEqual(configBodies, [{ onlyOnSuccess: true }], 'first toggle click from default OFF should request true')
    assert.strictEqual(toggle.getAttribute('aria-checked'), 'true', 'toggle should reflect persisted/updated true state')

    initialStateDef.resolve({ ok: true, status: 200, json: async () => ({ onlyOnSuccess: true }) })
    await flushMicrotasks()
    assert.strictEqual(toggle.getAttribute('aria-checked'), 'true', 'server true state should remain checked')
    win.__dshAfterworkTeardown()
  }

  // 10. Default countdownSec is 30s (preserving explicit values) and popup is anchored bottom-right
  {
    const rootA = { id: 'root-a', status: 'running' }

    const hDefault = createHarness({ agents: [rootA] })
    let fakeNow = 1000000
    const disposeDefault = hDefault.apply({}, { platform: 'win32', now: () => fakeNow })
    assert.strictEqual((await hDefault.callRoute('/api/dsh-afterwork/state')).json().countdownSec, 30, 'countdownSec should default to 30')

    await hDefault.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'shutdown' } })
    rootA.status = 'idle'
    hDefault.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(hDefault.spawned.length, 1)
    assert.deepStrictEqual(hDefault.spawned[0].argv, ['shutdown.exe', '/s', '/t', '35'], 'default shutdown timer should use 30s + 5s margin')
    const stAfter = (await hDefault.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(stAfter.deadline, fakeNow + 30000, 'default countdown deadline should be 30s from dispatch')
    await disposeDefault()

    const hExplicit = createHarness({ agents: [{ id: 'root-b', status: 'idle' }] })
    const disposeExplicit = hExplicit.apply({ countdownSec: 60 }, { platform: 'win32' })
    assert.strictEqual((await hExplicit.callRoute('/api/dsh-afterwork/state')).json().countdownSec, 60, 'explicit countdownSec: 60 must be preserved')
    await disposeExplicit()

    // UI CSS positions .dsh-aw-toast-stack at bottom-right and defaults countdownSec to 30 before /state resolves
    const initialStateDef = deferred()
    const dom = createMockDom(async (url) => {
      if (url.endsWith('/state')) return initialStateDef.promise
      return { ok: true, status: 200, json: async () => ({}) }
    })
    const { document: doc, window: win } = dom
    const sandbox = {
      window: win,
      document: doc,
      fetch: win.fetch,
      MutationObserver: win.MutationObserver,
      ResizeObserver: win.ResizeObserver,
      AbortController: win.AbortController,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Error,
      console,
    }
    vm.runInNewContext(uiSource, sandbox, { filename: 'ui.js' })
    const styleEl = doc.getElementById('dsh-aw-styles')
    assert.ok(styleEl, 'styles should be injected')
    assert.ok(styleEl.textContent.includes('.dsh-aw-toast-stack{position:fixed;bottom:16px;right:16px;'), 'toast stack should be positioned bottom-right')
    assert.ok(!styleEl.textContent.includes('.dsh-aw-toast-stack{position:fixed;top:16px;right:16px;'), 'toast stack should no longer be positioned top-right')

    initialStateDef.resolve({ ok: true, status: 200, json: async () => ({ armed: true, mode: 'shutdown', state: 'idle' }) })
    await flushMicrotasks()
    const menuFoot = doc.querySelector('.dsh-aw-menu-foot')
    assert.ok(menuFoot && menuFoot.textContent.includes('倒计时 30s'), 'UI fallback countdownSec should default to 30s')
    win.__dshAfterworkTeardown()
  }

  // 11. Screen-off (息屏) mode: cancellable countdown, mocked local execution, error/409 guards, and UI wiring
  {
    const rootA = { id: 'root-a', status: 'running' }
    let fakeNow = 2000000
    let screenOffDone = null
    const h = createHarness({
      agents: [rootA],
      spawn() {
        return { done: screenOffDone ? screenOffDone.promise : Promise.resolve({ exitCode: 0, signal: null }) }
      },
    })
    const dispose = h.apply({}, { platform: 'win32', now: () => fakeNow })

    // Cancel during default 30s countdown -> never spawns screen-off command or shutdown /a
    const armCancelRes = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'screenoff' } })
    assert.strictEqual(armCancelRes.status, 200)
    assert.strictEqual(armCancelRes.json().mode, 'screenoff')
    assert.strictEqual(armCancelRes.json().countdownSec, 30)
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    const cdState = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(cdState.state, 'countdown')
    assert.strictEqual(cdState.countdownMode, 'screenoff')
    assert.strictEqual(cdState.osScheduleState, 'none')
    assert.strictEqual(cdState.deadline, fakeNow + 30000)
    assert.strictEqual(h.spawned.length, 0)

    const cancelRes = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(cancelRes.status, 200)
    assert.strictEqual(cancelRes.json().ok, true)
    assert.strictEqual(cancelRes.json().mode, 'off')
    assert.strictEqual(cancelRes.json().state, 'idle')
    assert.strictEqual(h.flushNextTimer(), false, 'cancelled screenoff timer must not fire')
    assert.strictEqual(h.spawned.length, 0, 'cancelled screenoff must not spawn any command')

    // Normal trigger -> spawns mocked PowerShell SendMessageTimeout(SC_MONITORPOWER=2) and resets after exit
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'screenoff' } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 0)
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 1)
    assert.strictEqual(h.spawned[0].argv[0], 'powershell.exe')
    assert.deepStrictEqual(h.spawned[0].argv.slice(1, 7), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
    ])
    const screenOffCmd = h.spawned[0].argv[7]
    assert.ok(screenOffCmd.includes('SendMessageTimeout'), 'screenoff command must call Win32 SendMessageTimeout')
    assert.ok(screenOffCmd.includes('0xffff') && screenOffCmd.includes('0x0112') && screenOffCmd.includes('0xf170') && screenOffCmd.includes('0x0002'), 'screenoff command must broadcast WM_SYSCOMMAND/SC_MONITORPOWER with SMTO_ABORTIFHUNG')
    assert.ok(screenOffCmd.includes('GetLastWin32Error()'), 'screenoff command must check Win32 error on failure')
    assert.ok(!screenOffCmd.includes('"'), 'screenoff command should avoid embedded double quotes')
    assert.strictEqual(h.flushNextTimer(), true)
    assert.strictEqual((await h.callRoute('/api/dsh-afterwork/state')).json().mode, 'off')

    // Once spawned, /cancel rejects with 409; failed command resets cleanly with execute error
    screenOffDone = deferred()
    await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'screenoff' } })
    rootA.status = 'running'
    h.emit('agent/status', { agent: rootA, status: 'running' })
    rootA.status = 'idle'
    h.emit('agent/status', { agent: rootA, status: 'idle' })
    assert.strictEqual(h.flushNextTimer(), true)
    await flushMicrotasks()
    assert.strictEqual(h.spawned.length, 2)
    const lateCancel = await h.callRoute('/api/dsh-afterwork/cancel', { method: 'POST' })
    assert.strictEqual(lateCancel.status, 409)
    assert.strictEqual(lateCancel.json().localExecState, 'dispatched')

    screenOffDone.resolve({ exitCode: 1, signal: null, stderr: 'SendMessageTimeout returned 0' })
    await flushMicrotasks()
    const failedState = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(failedState.state, 'idle')
    assert.strictEqual(failedState.localExecState, 'none')
    assert.ok(failedState.lastError && failedState.lastError.op === 'execute' && failedState.lastError.message.includes('息屏'))
    await dispose()

    // UI menu item, trigger label, countdown banner, and cancel flow for screenoff
    const armBodies = []
    let cancelCalled = 0
    let serverState = {
      armed: false,
      mode: 'off',
      countdownMode: null,
      state: 'idle',
      osScheduleState: 'none',
      localExecState: 'none',
      deadline: 0,
      countdownSec: 30,
      onlyOnSuccess: false,
      agentsAvailable: true,
      activeCount: 1,
      rootCount: 1,
      erroredCount: 0,
      lastSkip: null,
      lastError: null,
    }
    const dom = createMockDom(async (url, init) => {
      if (url.endsWith('/state')) return { ok: true, status: 200, json: async () => serverState }
      if (url.endsWith('/arm') && init && init.method === 'POST') {
        const body = JSON.parse(init.body)
        armBodies.push(body)
        serverState = Object.assign({}, serverState, { armed: true, mode: body.mode })
        return { ok: true, status: 200, json: async () => Object.assign({ ok: true }, serverState) }
      }
      if (url.endsWith('/cancel') && init && init.method === 'POST') {
        cancelCalled += 1
        serverState = Object.assign({}, serverState, { armed: false, mode: 'off', countdownMode: null, state: 'idle', deadline: 0 })
        return { ok: true, status: 200, json: async () => Object.assign({ ok: true }, serverState) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    })
    const { document: doc, window: win } = dom
    const sandbox = {
      window: win,
      document: doc,
      fetch: win.fetch,
      MutationObserver: win.MutationObserver,
      ResizeObserver: win.ResizeObserver,
      AbortController: win.AbortController,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Error,
      console,
    }
    const nav = doc.createElement('nav')
    const moreBtn = doc.createElement('button')
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.textContent = '更多'
    nav.appendChild(moreBtn)
    const ws = doc.createElement('div')
    ws.setAttribute('data-slot', 'sidebar.workspaces')
    const sidebar = doc.createElement('div')
    sidebar.setAttribute('data-slot', 'sidebar')
    sidebar.appendChild(nav)
    sidebar.appendChild(ws)
    doc.body.appendChild(sidebar)

    vm.runInNewContext(uiSource, sandbox, { filename: 'ui.js' })
    dom.flushTimeouts()
    await flushMicrotasks()

    const screenOffItem = doc.querySelector('.dsh-aw-item[data-mode="screenoff"]')
    assert.ok(screenOffItem, 'screenoff menu item should exist')
    assert.ok(screenOffItem.textContent.includes('完成后息屏'))
    assert.ok(screenOffItem.textContent.includes('关闭显示器，电脑继续运行'))
    assert.ok(screenOffItem.querySelector('svg'), 'screenoff menu item should render an icon SVG')

    screenOffItem.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    assert.deepStrictEqual(armBodies, [{ mode: 'screenoff' }])
    assert.strictEqual(doc.querySelector('.dsh-aw-title').textContent, '完成后息屏')

    serverState = Object.assign({}, serverState, {
      state: 'countdown',
      countdownMode: 'screenoff',
      osScheduleState: 'none',
      deadline: Date.now() + 30000,
    })
    dom.runIntervals()
    await flushMicrotasks()

    const banner = doc.querySelector('.dsh-aw-toast.danger')
    assert.ok(banner.classList.contains('show'), 'countdown banner should be visible for screenoff')
    assert.ok(banner.querySelector('.b').textContent.includes('秒后自动息屏'))
    const bannerCancel = banner.querySelector('.dsh-aw-cancel-btn')
    assert.strictEqual(bannerCancel.textContent, '取消息屏')
    assert.ok(doc.querySelector('.dsh-aw-sr-only').textContent.includes('息屏'))

    bannerCancel.dispatchEvent({ type: 'click' })
    await flushMicrotasks()
    assert.strictEqual(cancelCalled, 1)
    assert.ok(!banner.classList.contains('show'), 'cancelling screenoff should hide countdown banner')
    win.__dshAfterworkTeardown()
  }

  testsCompleted = true
  console.log('all tests OK')
}

let testsCompleted = false
process.on('beforeExit', (code) => {
  if (!testsCompleted && code === 0) {
    console.error('FATAL: smoke-test exited before runTests() completed (dangling unresolved Promise)!')
    process.exit(1)
  }
})

runTests().then(() => {
  fs.rmSync(fakeHome, { recursive: true, force: true })
}).catch((err) => {
  fs.rmSync(fakeHome, { recursive: true, force: true })
  console.error(err)
  process.exit(1)
})
