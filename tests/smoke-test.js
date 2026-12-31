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

function flushMicrotasks(n = 8) {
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
    setTimeout(fn, ms) {
      const item = { fn, ms, cleared: false }
      timers.push(item)
      return () => { item.cleared = true }
    },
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

  return { ctx, routes, taps, spawned, timers, emit, callRoute, flushNextTimer, setAgentsBehavior }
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
  // 0. Non-win32 platform stays inert
  {
    const h = createHarness()
    const disposer = plugin._applyWithOptions(h.ctx, {}, { platform: 'linux' })
    assert.strictEqual(disposer, undefined)
    assert.strictEqual(h.routes.size, 0)
  }

  // 1. DSH 0.4.x webserver/index-inject, tapIndex fallback, HTTP & strict validation
  {
    const rootA = { id: 'root-a', status: 'idle', inbox: { nextTurn: [], nextStep: [] } }
    const h = createHarness({ agents: [rootA] })
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 30, marginSec: 5 }, { platform: 'win32' })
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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 60, marginSec: 5 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 60, marginSec: 5 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 20 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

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
    await flushMicrotasks(12)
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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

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
    await flushMicrotasks(12)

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 20, marginSec: 5 }, { platform: 'win32' })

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
    await flushMicrotasks(12)
    let st = (await h.callRoute('/api/dsh-afterwork/state')).json()
    assert.strictEqual(st.mode, 'off')
    assert.strictEqual(st.state, 'idle')
    assert.strictEqual(st.osScheduleState, 'none')

    // 6. User later arms restart with no new task activity -> MUST remain idle (no stale trigger!)
    const rearmRes = await h.callRoute('/api/dsh-afterwork/arm', { method: 'POST', body: { mode: 'restart' } })
    assert.strictEqual(rearmRes.status, 200)
    await flushMicrotasks(12)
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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 20, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    assert.deepStrictEqual(h.spawned[2].argv, ['rundll32', 'user32.dll,LockWorkStation'])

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose2 = plugin._applyWithOptions(h2.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose2 = plugin._applyWithOptions(h2.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose3 = plugin._applyWithOptions(h3.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32', localWatchdogTicks: 3 })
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
    const dispose2 = plugin._applyWithOptions(h2.ctx, { countdownSec: 15 }, { platform: 'win32', localWatchdogTicks: 2 })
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
    const dispose3 = plugin._applyWithOptions(h3.ctx, { countdownSec: 15 }, {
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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose2 = plugin._applyWithOptions(h2.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, { platform: 'win32' })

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
        const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15 }, {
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
    const dispose = plugin._applyWithOptions(h.ctx, { countdownSec: 15, onlyOnSuccess: true }, { platform: 'win32' })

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
    const dispose2 = plugin._applyWithOptions(h2.ctx, { countdownSec: 15, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })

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
    const dispose3 = plugin._applyWithOptions(h3.ctx, { countdownSec: 15, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })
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
    const dispose4 = plugin._applyWithOptions(h4.ctx, { countdownSec: 15, marginSec: 5, onlyOnSuccess: true }, { platform: 'win32' })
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
    const dispose5 = plugin._applyWithOptions(h5.ctx, { countdownSec: 10, marginSec: 0, onlyOnSuccess: true }, { platform: 'win32' })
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
