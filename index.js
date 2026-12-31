/**
 * dsh-afterwork — Automated Windows power actions after DeepSeek Harness tasks complete
 * 下班助手：任务完成后自动关机 / 重启 / 睡眠 / 休眠 / 锁屏 / 息屏（DeepSeek Harness 0.4.x 桌面版与 Web 版插件）
 *
 * Compatibility:
 *   - UI injection: subscribes to `webserver/index-inject` (DSH 0.4.x Desktop `dsh-app://app`
 *     and Web static server) AND keeps `webServer.tapIndex` as fallback for older Web builds.
 *   - Agent tracking: uses `agents.list()` (DSH 0.4.x) with optional `subagents.rootOf()`
 *     and falls back to legacy `agents.roots()` when present.
 *   - Zero external runtime dependencies; Windows only.
 *
 * Runtime log: $DSH_HOME/dsh-afterwork.log
 * License: MIT
 */
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const BASE = '/api/dsh-afterwork'
const UI_SCRIPT_SRC = BASE + '/ui.js'
const ABORT_RESOLVE = Symbol('abort_resolve')
const RESOLVE_TIMEOUT = Symbol('resolve_timeout')
const COMMAND_TIMEOUT = Symbol('command_timeout')
const ERROR_NO_SHUTDOWN_IN_PROGRESS = 1116
const GLOBAL_ABORT_HANDLES_KEY = Symbol.for('dsh-afterwork.survivingAbortHandles.v1')
const GLOBAL_TEST_ABORT_HANDLES_KEY = Symbol.for('dsh-afterwork.testHostSurvivingAbortHandles.v1')

function getProcessSurvivingAbortHandles() {
  if (!(globalThis[GLOBAL_ABORT_HANDLES_KEY] instanceof Set)) {
    globalThis[GLOBAL_ABORT_HANDLES_KEY] = new Set()
  }
  return globalThis[GLOBAL_ABORT_HANDLES_KEY]
}

function getTestHostAbortHandlesMap() {
  if (!(globalThis[GLOBAL_TEST_ABORT_HANDLES_KEY] instanceof WeakMap)) {
    globalThis[GLOBAL_TEST_ABORT_HANDLES_KEY] = new WeakMap()
  }
  return globalThis[GLOBAL_TEST_ABORT_HANDLES_KEY]
}

// Retain unresolved `shutdown /a` handles in a host/process-scoped registry that survives both
// plugin reapplication and CommonJS module reloads (Windows shutdown state is machine-wide).
// Production `apply()` uses the process-wide Symbol registry; `_applyWithOptions()` keys by mock `ctx`
// via a global WeakMap so isolated test harnesses stay independent (U1, V2, W2).
function getSurvivingAbortHandles(ctx, runtimeOpts) {
  if (runtimeOpts && runtimeOpts.survivingAbortHandles instanceof Set) {
    return runtimeOpts.survivingAbortHandles
  }
  if (!runtimeOpts) {
    return getProcessSurvivingAbortHandles()
  }
  if (ctx && typeof ctx === 'object') {
    const map = getTestHostAbortHandlesMap()
    let set = map.get(ctx)
    if (!set) {
      set = new Set()
      map.set(ctx, set)
    }
    return set
  }
  return new Set()
}
const ARMABLE_MODES = new Set(['shutdown', 'restart', 'sleep', 'hibernate', 'lock', 'screenoff'])
const VALID_MODES = new Set(['off', 'shutdown', 'restart', 'sleep', 'hibernate', 'lock', 'screenoff'])
const MODE_LABELS = {
  off: '未开启',
  shutdown: '关机',
  restart: '重启',
  sleep: '睡眠',
  hibernate: '休眠',
  lock: '锁屏',
  screenoff: '息屏',
}
// Use .NET Application.SetSuspendState(PowerState.Suspend) instead of `rundll32 powrprof.dll,SetSuspendState`:
// rundll32 passes an HWND as the first argument (bHibernate), which triggers hibernation when hibernation is enabled.
const SLEEP_PS_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  "if (-not [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)) { [Console]::Error.WriteLine('SetSuspendState returned false'); exit 1 }",
].join('; ')
// Invoke user32.dll LockWorkStation() via documented Win32 P/Invoke instead of `rundll32 user32.dll,LockWorkStation`
// so its Boolean return value and GetLastWin32Error() propagate reliably through a nonzero exit code.
// Uses `[char]34` to avoid embedding double quotes in the Windows command-line argument.
const LOCK_PS_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  '$q = [char]34',
  "Add-Type -Namespace DshAfterwork -Name NativeMethods -MemberDefinition ('[DllImport(' + $q + 'user32.dll' + $q + ', SetLastError = true)] public static extern bool LockWorkStation();')",
  "if (-not [DshAfterwork.NativeMethods]::LockWorkStation()) { $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error(); [Console]::Error.WriteLine('LockWorkStation returned false (Win32 error ' + $err + ')'); exit 1 }",
].join('; ')
// Turn off the Windows display while keeping the PC running via SendMessageTimeout(HWND_BROADCAST,
// WM_SYSCOMMAND, SC_MONITORPOWER, 2, SMTO_ABORTIFHUNG, 5000) so hung windows cannot block exit.
// Uses `[char]34` to avoid embedding double quotes in the Windows command-line argument.
const SCREEN_OFF_PS_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  '$q = [char]34',
  "Add-Type -Namespace DshAfterwork -Name DisplayPower -MemberDefinition ('[DllImport(' + $q + 'user32.dll' + $q + ', SetLastError = true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);')",
  '$result = [IntPtr]::Zero',
  "if ([DshAfterwork.DisplayPower]::SendMessageTimeout([IntPtr]0xffff, 0x0112, [IntPtr]0xf170, [IntPtr]2, 0x0002, 5000, [ref]$result) -eq [IntPtr]::Zero) { $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error(); [Console]::Error.WriteLine('SendMessageTimeout returned 0 (Win32 error ' + $err + ')'); exit 1 }",
].join('; ')
const LOCAL_POWER_COMMANDS = {
  sleep: {
    cmd: 'powershell',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', SLEEP_PS_COMMAND],
  },
  hibernate: {
    cmd: 'shutdown',
    args: ['/h'],
  },
  lock: {
    cmd: 'powershell',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', LOCK_PS_COMMAND],
  },
  screenoff: {
    cmd: 'powershell',
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', SCREEN_OFF_PS_COMMAND],
  },
}

function dshHome() {
  const env = process.env.DSH_HOME && String(process.env.DSH_HOME).trim()
  return env ? path.resolve(env) : path.join(os.homedir(), '.dsh')
}

function logPath() {
  return path.join(dshHome(), 'dsh-afterwork.log')
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map(String).join(' ')}`
  console.log('[dsh-afterwork]', ...args)
  try {
    const target = logPath()
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.appendFileSync(target, line + '\n', 'utf8')
  } catch { /* best-effort */ }
}

function clampInt(v, def, min, max) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : def
}

function normalizeTrustedOrigins(raw) {
  const set = new Set()
  if (!Array.isArray(raw)) return set
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    if (trimmed === 'dsh-app://app') {
      set.add(trimmed)
      continue
    }
    try {
      const u = new URL(trimmed)
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        set.add(u.origin)
      }
    } catch { /* ignore invalid origin entries */ }
  }
  return set
}

/** Normalize initial plugin config from cordis.patch.yml (no schema dependency). */
function normalizeConfig(raw) {
  const c = (raw && typeof raw === 'object') ? raw : {}
  return {
    /** GUI countdown seconds before power action executes. */
    countdownSec: clampInt(c.countdownSec, 30, 10, 600),
    /** Extra seconds added to OS `shutdown /t` command (startup slack). */
    marginSec: clampInt(c.marginSec, 5, 0, 60),
    /** Only run power action when the batch had no root agent/error. */
    onlyOnSuccess: c.onlyOnSuccess === true,
    /** Optional explicit allowlist of non-loopback public Web UI origins (e.g. reverse proxy). */
    trustedOrigins: normalizeTrustedOrigins(c.trustedOrigins),
  }
}

const UI_JS = fs.readFileSync(path.join(__dirname, 'ui.js'), 'utf8')

function readJsonBody(req, maxBytes = 4096) {
  return new Promise((resolve) => {
    const chunks = []
    let total = 0
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        failed = true
        resolve({ error: 'too_large' })
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (failed) return
      // Reserve legacy empty-body behavior strictly for zero-byte requests.
      if (total === 0) return resolve({ empty: true, value: null })
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return resolve({ error: 'invalid_json' })
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return resolve({ error: 'invalid_json' })
        }
        resolve({ empty: false, value: parsed })
      } catch {
        resolve({ error: 'invalid_json' })
      }
    })
    req.on('error', () => {
      if (!failed) {
        failed = true
        resolve({ error: 'read_error' })
      }
    })
  })
}

function isOriginAllowed(req, trustedOrigins) {
  const origin = req && req.headers ? req.headers.origin : undefined
  if (origin === undefined) return true
  if (origin === 'dsh-app://app') return true
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]') {
      return true
    }
    return Boolean(trustedOrigins && trustedOrigins.has(u.origin))
  } catch {
    return false
  }
}

function defaultCwd() {
  const sysRoot = process.env.SystemRoot
  if (typeof sysRoot === 'string' && sysRoot.trim().length > 0) return sysRoot
  return os.homedir()
}

function formatOutcomeError(command, outcome, err) {
  if (err) return `${command} 执行失败: ${err && err.message ? err.message : String(err)}`
  if (!outcome || typeof outcome !== 'object') return `${command} 返回未知状态`
  if (outcome.signal) return `${command} 被信号中断 (${outcome.signal})`
  if (outcome.exitCode !== 0) {
    const detail = outcome.stderr && String(outcome.stderr).trim()
    return `${command} 退出码 ${outcome.exitCode}${detail ? ': ' + detail : ''}`
  }
  return ''
}

function isOutcomeOk(outcome) {
  return Boolean(outcome && typeof outcome === 'object' && outcome.exitCode === 0 && !outcome.signal)
}

function isNoShutdownInProgress(outcome) {
  return Boolean(outcome && typeof outcome === 'object' && !outcome.signal && outcome.exitCode === ERROR_NO_SHUTDOWN_IN_PROGRESS)
}

function disposeList(list) {
  while (list.length > 0) {
    const d = list.pop()
    try { if (typeof d === 'function') d() } catch { /* ignore */ }
  }
}

function applyPlugin(ctx, rawConfig, runtimeOpts) {
  const platform = (runtimeOpts && runtimeOpts.platform) || process.platform
  const timerSetTimeout = (runtimeOpts && typeof runtimeOpts.setTimeout === 'function')
    ? runtimeOpts.setTimeout
    : setTimeout
  const timerClearTimeout = (runtimeOpts && typeof runtimeOpts.clearTimeout === 'function')
    ? runtimeOpts.clearTimeout
    : clearTimeout
  const now = (runtimeOpts && typeof runtimeOpts.now === 'function')
    ? runtimeOpts.now
    : () => Date.now()
  const disposeLocalWaitMs = clampInt(runtimeOpts && runtimeOpts.disposeLocalWaitMs, 3000, 0, 30000)
  const localWatchdogTicks = clampInt(runtimeOpts && runtimeOpts.localWatchdogTicks, 60, 1, 600)
  const localWatchdogIntervalMs = clampInt(runtimeOpts && runtimeOpts.localWatchdogIntervalMs, 1000, 10, 60000)
  const localKillConfirmMs = clampInt(runtimeOpts && runtimeOpts.localKillConfirmMs, 5000, 10, 60000)
  const localResolveTimeoutMs = clampInt(runtimeOpts && runtimeOpts.localResolveTimeoutMs, 10000, 10, 60000)
  const osMonitorIntervalMs = clampInt(runtimeOpts && runtimeOpts.osMonitorIntervalMs, 1000, 10, 60000)
  const osCommandTimeoutMs = clampInt(runtimeOpts && runtimeOpts.osCommandTimeoutMs, 5000, 10, 60000)
  const osResolveTimeoutMs = clampInt(runtimeOpts && runtimeOpts.osResolveTimeoutMs, 10000, 10, 60000)
  const osKillConfirmMs = clampInt(runtimeOpts && runtimeOpts.osKillConfirmMs, 2000, 10, 60000)
  const completionRetryIntervalMs = clampInt(runtimeOpts && runtimeOpts.completionRetryIntervalMs, 2000, 10, 60000)
  const completionRetryMaxAttempts = clampInt(runtimeOpts && runtimeOpts.completionRetryMaxAttempts, 15, 1, 100)
  const cfg = normalizeConfig(rawConfig)

  if (platform !== 'win32') {
    log(`当前平台 ${platform} 非 Windows（需要 Windows 电源命令），插件保持惰性`)
    return
  }

  const agents = ctx.get('agents')
  const subprocess = ctx.get('subprocess')
  const webServer = ctx.get('webServer')
  if (agents === undefined || subprocess === undefined) {
    log('缺少 agents/subprocess 服务，插件不加载')
    return
  }

  // ---------- agent helpers (DSH 0.4.x + legacy fallback) ----------
  function getSubagents() {
    try { return ctx.get('subagents') } catch { return undefined }
  }

  /**
   * Enumerate live agents, separating enumeration failure from an empty roster
   * so transient registry errors can NEVER look like "0 active tasks".
   */
  function readAgents() {
    try {
      if (typeof agents.list === 'function') {
        const list = agents.list()
        if (!Array.isArray(list)) {
          log('agents.list() 返回非数组，已阻止电源触发判断')
          return { ok: false, list: [] }
        }
        return { ok: true, list }
      }
      if (typeof agents.roots === 'function') {
        const list = agents.roots()
        if (!Array.isArray(list)) {
          log('agents.roots() 返回非数组，已阻止电源触发判断')
          return { ok: false, list: [] }
        }
        return { ok: true, list }
      }
      log('agents 服务缺少 list()/roots() 方法，已阻止电源触发判断')
      return { ok: false, list: [] }
    } catch (err) {
      log('枚举会话失败，已阻止电源触发判断:', err && err.message ? err.message : err)
      return { ok: false, list: [] }
    }
  }

  function rootOf(agent) {
    if (!agent) return null
    const subagents = getSubagents()
    if (subagents && typeof subagents.rootOf === 'function') {
      try {
        const root = subagents.rootOf(agent)
        if (root) return root
      } catch { /* agent not tracked in subagent tree -> treat as root */ }
    }
    return agent
  }

  function isRoot(agent) {
    if (!agent) return false
    if (typeof agents.list === 'function') {
      return rootOf(agent) === agent
    }
    if (typeof agents.roots === 'function') {
      try {
        const roots = agents.roots()
        return Array.isArray(roots) ? roots.includes(agent) : false
      } catch {
        return false
      }
    }
    return false
  }

  function countRoots(list) {
    if (typeof agents.list !== 'function') return list.length
    const seen = new Set()
    for (const a of list) {
      if (!a) continue
      const r = rootOf(a)
      if (r) seen.add(r)
    }
    return seen.size
  }

  function isAgentBusy(agent) {
    if (!agent) return false
    if (agent.status === 'running') return true
    const inbox = agent.inbox
    if (inbox && typeof inbox === 'object') {
      if (Array.isArray(inbox.nextTurn) && inbox.nextTurn.length > 0) return true
      if (Array.isArray(inbox.nextStep) && inbox.nextStep.length > 0) return true
    }
    return false
  }

  function countActive(list) {
    let count = 0
    for (const a of list) {
      if (isAgentBusy(a)) count += 1
    }
    return count
  }

  // ---------- state ----------
  const initialSnap = readAgents()
  let disposed = false
  let mode = 'off'                  // 'off' | 'shutdown' | 'restart' | 'sleep' | 'hibernate' | 'lock' | 'screenoff'
  let state = 'idle'                // 'idle' | 'countdown' | 'fired'
  let countdownMode = null          // mode currently counting down / fired
  let countdownSnapshot = null      // immutable { countdownSec, marginSec, totalSec } snapshot for active countdown
  let osScheduleState = 'none'      // 'none' | 'pending' | 'scheduled' | 'uncertain'
  let osScheduleExecutable = null   // exact argv[0] that succeeded for the active OS schedule
  let activeOsSchedule = null       // { handle, meta, abortedByZero, settledOk } for surviving `/s` or `/r` process
  const survivingAbortHandles = getSurvivingAbortHandles(ctx, runtimeOpts) // timed-out `/a` handles surviving termination (U1, V2)
  let localExecState = 'none'       // 'none' | 'dispatched' (irreversible sleep/hibernate/lock/screenoff spawned)
  let countdownToken = 0            // incremented on every countdown start/cancel to invalidate stale ops
  let controlSeq = 0                // monotonic arrival sequence for all explicit control requests (W1)
  let modeSeq = 0                   // latest committed mode-change / disarm intent sequence
  let pendingDisarmSeq = 0          // preserved explicit disarm seq across failed abort & auto recovery (R6)
  let batchActive = initialSnap.ok && countActive(initialSnap.list) > 0
  let pendingCompletionCheck = false
  let pendingControlOps = 0         // outstanding cancel / setMode operations
  let inflightCancel = null         // coalesced active cancelCountdown operation
  let errored = new Set()           // root agent ids that errored in the current batch
  let deadline = 0
  let actionTimer = null
  let firedTimer = null
  let osMonitorTimer = null
  let completionRetryTimer = null
  let completionRetryAttempts = 0
  let localWatchdogTimer = null
  let activeLocalHandle = null
  let activeLocalTermPromise = null
  let lastSkip = null               // { at, reason }
  let lastError = null              // { at, op, message }
  let commandChain = Promise.resolve()

  const coreDisposers = []          // event listeners, index injection, non-recovery routes
  const recoveryRouteDisposers = [] // /state and /cancel kept alive if disposal abort fails
  const pendingResolveAborters = new Set()

  function abortPendingResolves() {
    for (const fn of [...pendingResolveAborters]) {
      try { fn() } catch { /* ignore */ }
    }
  }

  function clearTimer(ref) {
    if (ref === null || ref === undefined) return
    try {
      if (typeof ref === 'function') ref()
      else timerClearTimeout(ref)
    } catch { /* ignore */ }
  }

  // Always use Node's native timers (or test-injected timers via runtimeOpts) rather than
  // `ctx.setTimeout`: Cordis 4.x registers `ctx.setTimeout` as an accessor over `std:timer`
  // which throws `cannot get property "std:timer" without inject` when uninjected, and
  // `ctx.effect()` inside `cordis-plugin-timer` also throws `INACTIVE_EFFECT` during dispose.
  function scheduleTimeout(fn, ms) {
    return timerSetTimeout(fn, ms)
  }

  function enqueueCommand(task) {
    const next = commandChain.then(task, task)
    // Keep the shared queue alive even if an unexpected rejection occurs.
    commandChain = next.then(() => undefined, () => undefined)
    return next
  }

  function invokeTerminateOnce(handle) {
    if (!handle || typeof handle !== 'object') {
      return Promise.resolve({ attempted: false, ok: false, error: 'no terminate method' })
    }
    if (activeLocalHandle === handle && activeLocalTermPromise) {
      return activeLocalTermPromise
    }
    const p = (async () => {
      const methods = ['kill', 'abort', 'terminate']
      let attempted = false
      let lastErr = ''
      for (const name of methods) {
        if (typeof handle[name] !== 'function') continue
        attempted = true
        try {
          const ret = await Promise.resolve(handle[name]())
          if (ret === false) {
            lastErr = `${name}() returned false`
            continue
          }
          return { attempted: true, ok: true, method: name }
        } catch (err) {
          lastErr = `${name}() failed: ${err && err.message ? err.message : String(err)}`
        }
      }
      return { attempted, ok: false, error: lastErr || 'no terminate method' }
    })()
    p.catch(() => {})
    if (activeLocalHandle === handle) {
      activeLocalTermPromise = p
    }
    return p
  }

  async function tryTerminateHandle(handle, timeoutMs) {
    const termPromise = invokeTerminateOnce(handle)
    const donePromise = handle && handle.done && typeof handle.done.then === 'function'
      ? handle.done.then(
        () => ({ attempted: true, ok: true, exited: true }),
        () => ({ attempted: true, ok: true, exited: true })
      )
      : null
    let timer = null
    const racers = [
      termPromise,
      new Promise((resolve) => {
        timer = scheduleTimeout(() => {
          timer = null
          resolve({ attempted: true, ok: false, timedOut: true, error: 'terminate timed out' })
        }, timeoutMs)
      }),
    ]
    if (donePromise) racers.push(donePromise)
    try {
      return await Promise.race(racers)
    } finally {
      clearTimer(timer)
    }
  }

  function clearLocalWatchdog() {
    clearTimer(localWatchdogTimer)
    localWatchdogTimer = null
  }

  function startLocalWatchdog(handle, label) {
    clearLocalWatchdog()
    let awakeTicks = 0
    const tick = () => {
      localWatchdogTimer = null
      if (disposed || activeLocalHandle !== handle) return
      awakeTicks += 1
      if (awakeTicks < localWatchdogTicks) {
        localWatchdogTimer = scheduleTimeout(tick, localWatchdogIntervalMs)
        return
      }
      void tryTerminateHandle(handle, localKillConfirmMs).then((term) => {
        if (disposed || activeLocalHandle !== handle || term.exited) return
        if (!term.ok) {
          setLastError('execute', `${label}进程长时间未退出，终止进程失败（${term.error}）；等待系统返回或请手动检查`)
          return
        }
        log(`${label}进程连续 ${awakeTicks} 个活跃周期未退出，已尝试通过 ${term.method}() 终止进程`)
        localWatchdogTimer = scheduleTimeout(() => {
          localWatchdogTimer = null
          if (disposed || activeLocalHandle !== handle) return
          setLastError('execute', `${label}进程终止后仍未退出，等待系统返回或请手动检查`)
        }, localKillConfirmMs)
      }, () => { /* guarded inside tryTerminateHandle */ })
    }
    localWatchdogTimer = scheduleTimeout(tick, localWatchdogIntervalMs)
  }

  function checkReadyBeforeSpawn(token) {
    if (disposed || token !== countdownToken) return { ok: false, reason: 'stale' }
    if (cfg.onlyOnSuccess && errored.size > 0) return { ok: false, reason: 'batch_errored' }
    const snap = readAgents()
    if (!snap.ok) return { ok: false, reason: 'agents_unavailable' }
    if (countActive(snap.list) > 0) return { ok: false, reason: 'active_tasks' }
    return { ok: true }
  }

  function handlePreSpawnBlock(reason, token, label, isOsSchedule) {
    if (disposed || token !== countdownToken) return
    if (reason === 'active_tasks') {
      log(`${isOsSchedule ? '计划系统' : '执行'}${label}前检测到活跃或排队任务，已自动取消本次倒计时（模式保持开启）`)
      batchActive = true
      pendingCompletionCheck = false
      resetCountdownState()
    } else if (reason === 'agents_unavailable') {
      log(`${isOsSchedule ? '计划系统' : '执行'}${label}前枚举会话失败，已中止本次倒计时（模式保持开启）`)
      batchActive = false
      pendingCompletionCheck = false
      resetCountdownState()
    } else if (reason === 'batch_errored') {
      lastSkip = {
        at: now(),
        reason: `本批次有 ${errored.size} 个会话出错，已跳过自动${label}（模式保持开启）`,
      }
      log(lastSkip.reason)
      batchActive = false
      pendingCompletionCheck = false
      resetCountdownState()
    }
  }

  async function runCommand(command, args, opts) {
    const shouldAbortBeforeSpawn = opts && opts.shouldAbortBeforeSpawn
    const onBeforeSpawn = opts && opts.onBeforeSpawn
    const onSpawned = opts && opts.onSpawned
    const onSettled = opts && opts.onSettled
    const fixedExecutable = opts && typeof opts.fixedExecutable === 'string' && opts.fixedExecutable.length > 0
      ? opts.fixedExecutable
      : null
    const resolveTimeoutMs = opts && typeof opts.resolveTimeoutMs === 'number' && opts.resolveTimeoutMs > 0
      ? opts.resolveTimeoutMs
      : 0
    const timeoutMs = opts && typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
      ? opts.timeoutMs
      : 0
    const killConfirmMs = opts && typeof opts.killConfirmMs === 'number' && opts.killConfirmMs > 0
      ? opts.killConfirmMs
      : osKillConfirmMs

    if (shouldAbortBeforeSpawn && shouldAbortBeforeSpawn()) {
      return { ok: false, skipped: true }
    }

    let argv = [fixedExecutable || command, ...args]
    if (!fixedExecutable) {
      try {
        const resolvePromise = Promise.resolve().then(() => subprocess.resolveExecutable(command))
        resolvePromise.catch(() => {})
        let exe
        const racers = [resolvePromise]
        let aborter = null
        let resolveTimer = null
        if (shouldAbortBeforeSpawn) {
          racers.push(new Promise((resolve) => {
            aborter = () => resolve(ABORT_RESOLVE)
            pendingResolveAborters.add(aborter)
          }))
        }
        if (resolveTimeoutMs > 0) {
          racers.push(new Promise((resolve) => {
            resolveTimer = scheduleTimeout(() => {
              resolveTimer = null
              resolve(RESOLVE_TIMEOUT)
            }, resolveTimeoutMs)
          }))
        }
        try {
          exe = racers.length === 1 ? await resolvePromise : await Promise.race(racers)
        } finally {
          if (aborter) pendingResolveAborters.delete(aborter)
          clearTimer(resolveTimer)
        }
        if (exe === ABORT_RESOLVE) {
          return { ok: false, skipped: true }
        }
        if (exe === RESOLVE_TIMEOUT) {
          log(`解析 ${command} 路径超时（${resolveTimeoutMs}ms），回退使用命令名`)
        } else if (typeof exe === 'string' && exe.length > 0) {
          argv = [exe, ...args]
        }
      } catch { /* fall back to bare command name on PATH */ }
    }

    if (shouldAbortBeforeSpawn && shouldAbortBeforeSpawn()) {
      return { ok: false, skipped: true }
    }

    let spawned = false
    let handle = null
    try {
      if (onBeforeSpawn) onBeforeSpawn(argv[0])
      handle = subprocess.spawn({
        argv,
        cwd: defaultCwd(),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
        graceMs: 15000,
      })
      spawned = true
      if (onSpawned) onSpawned(handle)
      try {
        let outcome
        if (timeoutMs > 0) {
          let cmdTimer = null
          const timedOutPromise = new Promise((resolve) => {
            cmdTimer = scheduleTimeout(() => {
              cmdTimer = null
              resolve(COMMAND_TIMEOUT)
            }, timeoutMs)
          })
          try {
            outcome = await Promise.race([handle.done, timedOutPromise])
          } finally {
            clearTimer(cmdTimer)
          }
          if (outcome === COMMAND_TIMEOUT) {
            const term = await tryTerminateHandle(handle, killConfirmMs)
            if (term && term.exited) {
              try {
                const settledOutcome = await handle.done
                log(`${command} 进程退出:`, JSON.stringify(settledOutcome))
                if (isOutcomeOk(settledOutcome)) {
                  return { ok: true, outcome: settledOutcome, executable: argv[0], exited: true }
                }
                // After a timeout + termination attempt, any abnormal/nonzero exit is termination-induced
                // and cannot prove Windows did not already accept the command (R1).
                const errMsg = formatOutcomeError(command, settledOutcome)
                return {
                  ok: false,
                  timedOut: true,
                  uncertain: true,
                  exited: true,
                  outcome: settledOutcome,
                  executable: argv[0],
                  handle,
                  error: `${command} 执行超时后异常退出（${errMsg}）`,
                }
              } catch (err) {
                const msg = formatOutcomeError(command, null, err)
                log(msg)
                return {
                  ok: false,
                  timedOut: true,
                  uncertain: true,
                  exited: true,
                  executable: argv[0],
                  handle,
                  error: `${command} 执行超时后异常中止（${msg}）`,
                }
              }
            }
            const termNote = term && term.ok
              ? `已尝试通过 ${term.method}() 终止进程`
              : `终止进程失败（${(term && term.error) || '未知错误'}）`
            const msg = `${command} 执行超时（${timeoutMs}ms，${termNote}）`
            log(msg)
            return { ok: false, timedOut: true, uncertain: true, exited: false, executable: argv[0], handle, error: msg }
          }
        } else {
          outcome = await handle.done
        }
        log(`${command} 进程退出:`, JSON.stringify(outcome))
        if (isOutcomeOk(outcome)) return { ok: true, outcome, executable: argv[0], exited: true }
        // Distinguish confirmed normal nonzero exit from indeterminate abnormal termination (signal or
        // missing exitCode) even when it happens before the timeout fires (T3).
        const isConfirmedNormalRejection = Boolean(
          outcome && typeof outcome === 'object' && !outcome.signal && typeof outcome.exitCode === 'number'
        )
        return {
          ok: false,
          uncertain: !isConfirmedNormalRejection,
          exited: true,
          outcome,
          executable: argv[0],
          handle,
          error: formatOutcomeError(command, outcome),
        }
      } finally {
        if (onSettled) onSettled(handle)
      }
    } catch (err) {
      const msg = formatOutcomeError(command, null, err)
      log(msg)
      // If `subprocess.spawn()` succeeded and `handle.done` subsequently rejected, the OS outcome is
      // indeterminate (T3); if `spawn()` itself threw, no process ran.
      return {
        ok: false,
        uncertain: spawned,
        exited: true,
        executable: argv[0],
        handle,
        error: msg,
      }
    }
  }

  function clearOsMonitor() {
    clearTimer(osMonitorTimer)
    osMonitorTimer = null
  }

  function clearCompletionRetry() {
    clearTimer(completionRetryTimer)
    completionRetryTimer = null
    completionRetryAttempts = 0
  }

  function clearTimers() {
    clearTimer(actionTimer)
    actionTimer = null
    clearTimer(firedTimer)
    firedTimer = null
    clearOsMonitor()
  }

  function resetCountdownState() {
    state = 'idle'
    countdownMode = null
    countdownSnapshot = null
    deadline = 0
    clearTimers()
  }

  function setLastError(op, message) {
    lastError = { at: now(), op, message }
    log(`[error:${op}]`, message)
  }

  function hasActiveOsSchedule() {
    return osScheduleState === 'pending' || osScheduleState === 'scheduled' || osScheduleState === 'uncertain'
  }

  function startOsMonitor(token, label) {
    clearOsMonitor()
    if (disposed || token !== countdownToken || state !== 'countdown' || !hasActiveOsSchedule()) return
    const tick = () => {
      osMonitorTimer = null
      if (disposed || token !== countdownToken || state !== 'countdown' || !hasActiveOsSchedule()) return
      const snap = readAgents()
      if (!snap.ok) {
        log(`倒计时期间枚举会话失败，已自动取消系统${label}（模式保持开启）`)
        batchActive = false
        pendingCompletionCheck = false
        void cancelCountdown({ disarm: false })
        return
      }
      if (countActive(snap.list) > 0) {
        log('倒计时期间检测到活跃或排队任务，自动取消倒计时（模式保持开启）')
        batchActive = true
        pendingCompletionCheck = false
        void cancelCountdown({ disarm: false })
        return
      }
      osMonitorTimer = scheduleTimeout(tick, osMonitorIntervalMs)
    }
    osMonitorTimer = scheduleTimeout(tick, osMonitorIntervalMs)
  }

  function scheduleOsFiredTimer(token, label, effectiveDeadlineMs) {
    clearTimer(firedTimer)
    firedTimer = null
    if (disposed || token !== countdownToken) return
    const remainMs = Math.max(1000, effectiveDeadlineMs - now())
    firedTimer = scheduleTimeout(() => {
      firedTimer = null
      if (disposed || token !== countdownToken) return
      // While a surviving scheduling process is still alive, actual submission timing is unknown;
      // keep `state = 'countdown'` and keep the OS readiness monitor running (AW-02).
      if (activeOsSchedule !== null) return
      clearOsMonitor()
      state = 'fired'
      log(`系统${label}指令已生效（无法取消）`)
    }, remainMs)
  }

  function onLateOsScheduleSettled(entry, lateOutcome, lateErr) {
    const meta = entry.meta
    entry.settledOk = isOutcomeOk(lateOutcome)
    entry.settledAt = now()
    if (activeOsSchedule === entry) {
      activeOsSchedule = null
    }
    if (lateErr) {
      log(`残留的系统${meta.label}进程异常退出:`, lateErr && lateErr.message ? lateErr.message : String(lateErr))
    } else {
      log(`残留的系统${meta.label}进程延迟退出:`, JSON.stringify(lateOutcome))
    }

    // If this generation's surviving handle was already confirmed dead and reconciled by a post-exit `/a`,
    // never touch shared state or interfere with any newer countdown generation (T2, AW-01).
    if (entry.reconciledAfterExit) {
      return
    }

    // If an abort is currently in flight, `runCancel` captured `survivingAtAbortStart` and will
    // execute the mandatory post-exit verification `/a` (T1, AW-01). Do not mutate shared state here.
    if (inflightCancel !== null) {
      return
    }

    // Guard against interfering with any newer unrelated countdown generation (T2 defense-in-depth).
    if (countdownToken !== meta.token && (state !== 'idle' || osScheduleState === 'scheduled' || osScheduleState === 'pending') && osScheduleState !== 'uncertain') {
      return
    }

    const wantDisarm = disposed || mode === 'off' || (pendingDisarmSeq > 0 && pendingDisarmSeq === modeSeq)
    const cancelledOrStale = wantDisarm || countdownToken !== meta.token

    if (entry.settledOk) {
      // Surviving scheduling process succeeded late after timing out — its actual Windows submission time
      // cannot be established reliably and readiness may have changed. Always abort the ambiguous schedule
      // instead of leaving an unmonitored or stale countdown running (AW-02).
      osScheduleState = 'scheduled'
      osScheduleExecutable = meta.executable || 'shutdown'
      countdownMode = meta.targetMode
      countdownSnapshot = {
        countdownSec: meta.countdownSec,
        marginSec: meta.marginSec,
        totalSec: meta.totalSec,
      }
      deadline = now() + meta.countdownSec * 1000
      state = 'countdown'
      log(`残留的系统${meta.label}进程延迟成功，正在立即补发 shutdown /a 取消`)
      const opts = wantDisarm
        ? { disarm: true, seq: (pendingDisarmSeq > 0 && pendingDisarmSeq === modeSeq) ? pendingDisarmSeq : modeSeq }
        : { disarm: false }
      const expectedModeSeq = modeSeq
      void cancelCountdown(opts).then((result) => {
        // Record a persistent skip notice after reconciliation succeeds so UI polls see why the
        // ambiguous late shutdown was aborted (AW-15).
        if (!disposed && !cancelledOrStale && result && result.ok && modeSeq === expectedModeSeq && mode !== 'off') {
          lastSkip = {
            at: now(),
            reason: `原超时的系统${meta.label}进程延迟完成，因提交时间不明确已自动取消以避免误操作（模式保持开启）`,
          }
          log(lastSkip.reason)
        }
      }, () => { /* cancelCountdown never rejects */ })
      return
    }

    // Surviving scheduling process exited without ok: ALWAYS reconcile an uncertain schedule once the
    // process is confirmed dead (even without prior manual cancel) so we never stall at 0s (R2, AW-12).
    if (osScheduleState === 'uncertain') {
      const opts = wantDisarm
        ? { disarm: true, seq: (pendingDisarmSeq > 0 && pendingDisarmSeq === modeSeq) ? pendingDisarmSeq : modeSeq }
        : { disarm: false }
      const expectedModeSeq = modeSeq
      void cancelCountdown(opts).then((result) => {
        if (!disposed && !cancelledOrStale && result && result.ok && modeSeq === expectedModeSeq && mode !== 'off') {
          lastSkip = {
            at: now(),
            reason: `原超时的系统${meta.label}进程异常退出，已完成状态核对并取消本次倒计时（模式保持开启）`,
          }
          log(lastSkip.reason)
        }
      }, () => { /* cancelCountdown never rejects */ })
    }
  }

  function trackSurvivingAbortHandle(handle) {
    if (!handle || survivingAbortHandles.has(handle)) return
    survivingAbortHandles.add(handle)
    if (handle.done && typeof handle.done.then === 'function') {
      Promise.resolve(handle.done).then(
        (lateOutcome) => {
          survivingAbortHandles.delete(handle)
          log('残留的 shutdown /a 进程延迟退出:', JSON.stringify(lateOutcome))
        },
        (lateErr) => {
          survivingAbortHandles.delete(handle)
          log('残留的 shutdown /a 进程异常退出:', lateErr && lateErr.message ? lateErr.message : String(lateErr))
        }
      )
    }
  }

  async function reapSurvivingAbortHandles(timeoutOverrideMs) {
    const waitMs = (typeof timeoutOverrideMs === 'number' && timeoutOverrideMs > 0)
      ? Math.min(osKillConfirmMs, timeoutOverrideMs)
      : osKillConfirmMs
    await Promise.all([...survivingAbortHandles].map(async (h) => {
      const term = await tryTerminateHandle(h, waitMs)
      if (term && term.exited) {
        survivingAbortHandles.delete(h)
      }
    }))
    return survivingAbortHandles.size
  }

  function startCountdown() {
    if (disposed || state !== 'idle' || mode === 'off') return
    clearCompletionRetry()
    const targetMode = mode
    const label = MODE_LABELS[targetMode] || targetMode
    // Snapshot countdownSec and marginSec at countdown creation so mid-countdown config edits
    // apply only to future countdowns and never desync UI from Windows `/t` (R3).
    const snapCountdownSec = cfg.countdownSec
    const snapMarginSec = cfg.marginSec
    const totalSec = snapCountdownSec + snapMarginSec
    countdownToken += 1
    const token = countdownToken
    state = 'countdown'
    countdownMode = targetMode
    countdownSnapshot = { countdownSec: snapCountdownSec, marginSec: snapMarginSec, totalSec }
    lastError = null
    log(`★ 全部任务完成 → ${snapCountdownSec} 秒后执行：${label}（可在界面取消）`)

    if (targetMode === 'shutdown' || targetMode === 'restart') {
      osScheduleState = 'pending'
      // Keep deadline=0 while resolving/spawning; establish actual deadline at dispatch time (M5).
      deadline = 0
      const flag = targetMode === 'restart' ? '/r' : '/s'
      // Bound scheduling timeout & kill confirmation well within the OS deadline so cancellation
      // still has room to run even for the minimum 10s / marginSec=0 countdown (R4).
      const schedTimeoutMs = Math.min(osCommandTimeoutMs, Math.max(1000, Math.floor(totalSec * 1000 * 0.4)))
      const schedKillConfirmMs = Math.min(osKillConfirmMs, Math.max(500, Math.floor(totalSec * 1000 * 0.2)))

      void enqueueCommand(async () => {
        if (survivingAbortHandles.size > 0) {
          await reapSurvivingAbortHandles()
          if (survivingAbortHandles.size > 0) {
            osScheduleState = 'none'
            osScheduleExecutable = null
            setLastError('schedule', `之前超时的 shutdown /a 进程仍在运行（共 ${survivingAbortHandles.size} 个）且未能终止，为避免误取消新计划已阻止本次系统${label}；请等待该进程退出后重试`)
            if (token === countdownToken) {
              resetCountdownState()
              syncBatchAfterDisarm()
            }
            return
          }
        }
        let blockReason = null
        let dispatchAt = 0
        const res = await runCommand('shutdown', [flag, '/t', String(totalSec)], {
          resolveTimeoutMs: osResolveTimeoutMs,
          timeoutMs: schedTimeoutMs,
          killConfirmMs: schedKillConfirmMs,
          shouldAbortBeforeSpawn: () => {
            const check = checkReadyBeforeSpawn(token)
            if (!check.ok) {
              blockReason = check.reason
              return true
            }
            return false
          },
          onBeforeSpawn: () => {
            dispatchAt = now()
            if (!disposed && token === countdownToken) {
              deadline = dispatchAt + snapCountdownSec * 1000
            }
          },
          onSpawned: () => {
            // Begin OS readiness monitoring immediately at dispatch so queued work is detected
            // even while the scheduling process is still settling (R4).
            if (!disposed && token === countdownToken) {
              startOsMonitor(token, label)
            }
          },
        })

        if (res.skipped) {
          if (osScheduleState === 'pending') {
            osScheduleState = 'none'
            osScheduleExecutable = null
          }
          handlePreSpawnBlock(blockReason, token, label, true)
          return
        }

        if (res.uncertain) {
          // Process timed out, or terminated abnormally/indeterminately after spawn (signal or done rejection):
          // Windows may have already accepted the shutdown! Mark schedule as uncertain so recovery controls
          // and `/cancel` (`shutdown /a`) stay required before confirming cancellation (R1, R2, T3).
          osScheduleState = 'uncertain'
          osScheduleExecutable = res.executable || 'shutdown'
          if (!res.exited && res.handle && res.handle.done && typeof res.handle.done.then === 'function') {
            const entry = {
              handle: res.handle,
              reconciledAfterExit: false,
              settledOk: false,
              meta: {
                token,
                targetMode,
                label,
                executable: osScheduleExecutable,
                countdownSec: snapCountdownSec,
                marginSec: snapMarginSec,
                totalSec,
              },
            }
            activeOsSchedule = entry
            Promise.resolve(entry.handle.done).then(
              (lateOutcome) => onLateOsScheduleSettled(entry, lateOutcome, null),
              (lateErr) => onLateOsScheduleSettled(entry, null, lateErr)
            )
          }
          setLastError('schedule', `计划系统${label}状态未确认（系统可能已接受指令）：${res.error}；请立即取消或手动运行 shutdown /a`)
          if (!disposed && token === countdownToken) {
            const baseAt = dispatchAt || now()
            if (!deadline) deadline = baseAt + snapCountdownSec * 1000
            startOsMonitor(token, label)
            scheduleOsFiredTimer(token, label, baseAt + (totalSec + 5) * 1000)
          }
          return
        }

        if (!res.ok) {
          osScheduleState = 'none'
          osScheduleExecutable = null
          setLastError('schedule', `计划系统${label}失败：${res.error || '未知错误'}`)
          if (token === countdownToken) {
            resetCountdownState()
            syncBatchAfterDisarm()
          }
          return
        }

        // Windows accepted the scheduled shutdown/restart; record the exact executable that succeeded.
        osScheduleState = 'scheduled'
        osScheduleExecutable = res.executable || 'shutdown'

        // If cancelled or disposed while `shutdown /s /t` was in flight, the queued cancel op runs next.
        if (disposed || token !== countdownToken) {
          return
        }

        const baseAt = dispatchAt || now()
        if (!deadline) deadline = baseAt + snapCountdownSec * 1000
        startOsMonitor(token, label)
        scheduleOsFiredTimer(token, label, baseAt + (totalSec + 5) * 1000)
      })
      return
    }

    // Local actions (sleep, hibernate, lock, screenoff) execute only when the countdown reaches 0 (100% cancellable until spawn).
    osScheduleState = 'none'
    localExecState = 'none'
    deadline = now() + snapCountdownSec * 1000
    actionTimer = scheduleTimeout(() => {
      actionTimer = null
      if (disposed || token !== countdownToken) return
      void enqueueCommand(async () => {
        const preCheck = checkReadyBeforeSpawn(token)
        if (!preCheck.ok) {
          handlePreSpawnBlock(preCheck.reason, token, label, false)
          return
        }
        log(`倒计时结束，准备执行：${label}`)
        const spec = LOCAL_POWER_COMMANDS[targetMode]
        if (!spec) {
          setLastError('execute', `未知电源操作模式：${targetMode}`)
          if (token === countdownToken) {
            resetCountdownState()
            syncBatchAfterDisarm()
          }
          return
        }
        let blockReason = null
        const res = await runCommand(spec.cmd, spec.args, {
          resolveTimeoutMs: localResolveTimeoutMs,
          shouldAbortBeforeSpawn: () => {
            const check = checkReadyBeforeSpawn(token)
            if (!check.ok) {
              blockReason = check.reason
              return true
            }
            return false
          },
          onBeforeSpawn: () => {
            localExecState = 'dispatched'
            state = 'fired'
          },
          onSpawned: (handle) => {
            activeLocalHandle = handle
            activeLocalTermPromise = null
            startLocalWatchdog(handle, label)
          },
          onSettled: (handle) => {
            clearLocalWatchdog()
            if (activeLocalHandle === handle) {
              activeLocalHandle = null
              activeLocalTermPromise = null
            }
          },
        })

        if (res.skipped) {
          handlePreSpawnBlock(blockReason, token, label, false)
          return
        }

        if (disposed) {
          localExecState = 'none'
          return
        }

        if (!res.ok) {
          localExecState = 'none'
          setLastError('execute', `执行${label}失败：${res.error || '未知错误'}`)
          if (token === countdownToken) {
            resetCountdownState()
            syncBatchAfterDisarm()
          }
          return
        }

        // Reset cleanly ~5s after the command exits so waking from sleep/hibernate or locking starts fresh.
        firedTimer = scheduleTimeout(() => {
          localExecState = 'none'
          if (disposed || token !== countdownToken) return
          mode = 'off'
          resetCountdownState()
          syncBatchAfterDisarm()
        }, 5000)
      })
    }, snapCountdownSec * 1000)
  }

  function scheduleCompletionRetry() {
    if (disposed || mode === 'off' || !batchActive || !pendingCompletionCheck) return
    if (completionRetryTimer !== null) return
    if (completionRetryAttempts >= completionRetryMaxAttempts) {
      log(`枚举会话连续失败 ${completionRetryAttempts} 次，已放弃本次自动触发（模式保持开启）`)
      pendingCompletionCheck = false
      batchActive = false
      completionRetryAttempts = 0
      return
    }
    completionRetryAttempts += 1
    completionRetryTimer = scheduleTimeout(() => {
      completionRetryTimer = null
      if (disposed || mode === 'off' || !batchActive || !pendingCompletionCheck) {
        completionRetryAttempts = 0
        return
      }
      tryCompleteBatch()
    }, completionRetryIntervalMs)
  }

  function tryCompleteBatch() {
    if (disposed) return
    if (!batchActive) {
      clearCompletionRetry()
      return
    }
    const snap = readAgents()
    if (!snap.ok) {
      // If already armed, retry completion check with a bounded cancellable timer (M6).
      if (mode !== 'off') {
        pendingCompletionCheck = true
        scheduleCompletionRetry()
      }
      return
    }
    clearCompletionRetry()
    if (countActive(snap.list) > 0) {
      pendingCompletionCheck = false
      return
    }

    if (
      state !== 'idle' ||
      osScheduleState !== 'none' ||
      localExecState !== 'none' ||
      inflightCancel !== null ||
      pendingControlOps > 0
    ) {
      // Preserve completion so it is re-evaluated only after all control ops settle.
      pendingCompletionCheck = true
      return
    }

    pendingCompletionCheck = false
    batchActive = false
    if (mode === 'off') return
    if (cfg.onlyOnSuccess && errored.size > 0) {
      const label = MODE_LABELS[mode] || mode
      lastSkip = {
        at: now(),
        reason: `本批次有 ${errored.size} 个会话出错，已跳过自动${label}（模式保持开启）`,
      }
      log(lastSkip.reason)
      return
    }
    startCountdown()
  }

  function syncBatchAfterDisarm() {
    pendingCompletionCheck = false
    clearCompletionRetry()
    const snap = readAgents()
    if (!snap.ok || countActive(snap.list) === 0) {
      batchActive = false
    }
  }

  function flushPendingCompletionIfSettled() {
    if (disposed || pendingControlOps > 0 || inflightCancel !== null) return
    if (mode === 'off') {
      if (pendingCompletionCheck) syncBatchAfterDisarm()
      return
    }
    if (
      pendingCompletionCheck &&
      state === 'idle' &&
      osScheduleState === 'none' &&
      localExecState === 'none'
    ) {
      tryCompleteBatch()
    }
  }

  /**
   * Cancel an active countdown (or pending/confirmed OS shutdown) serialized behind
   * any in-flight scheduling command so `/a` can never race ahead of `/s /t` or `/r /t`.
   * Concurrent cancellation requests for the same countdown coalesce into one operation,
   * and any manual disarm intent synchronously takes priority over automatic re-triggering.
   * Rejects cancellation with status 409 if an irreversible local action (sleep/hibernate/lock/screenoff)
   * has already been spawned.
   * @param {{ disarm?: boolean }} opts
   * @returns {Promise<{ ok: boolean, status?: number, error?: string }>}
   */
  function cancelCountdown(opts) {
    const shouldDisarm = !opts || opts.disarm !== false
    const prevState = state
    const prevMode = countdownMode || mode
    const prevDeadline = deadline
    const prevSnapshot = countdownSnapshot
    const prevLabel = MODE_LABELS[prevMode] || '操作'

    if (localExecState === 'dispatched') {
      const msg = `${prevLabel}指令已发出并正在执行，无法取消`
      log(msg)
      return Promise.resolve({ ok: false, status: 409, error: msg })
    }

    let effectiveDisarm = shouldDisarm
    let effectiveDisarmSeq = 0

    if (shouldDisarm) {
      // Manual disarm synchronously cancels any deferred auto-rearm check and persists disarm intent
      // across failed abort attempts until reconciled or superseded by a newer explicit arm (R6).
      const disarmSeq = (opts && typeof opts.seq === 'number') ? opts.seq : ++controlSeq
      if (disarmSeq > modeSeq) modeSeq = disarmSeq
      effectiveDisarmSeq = disarmSeq
      pendingDisarmSeq = disarmSeq
      pendingCompletionCheck = false
      if (inflightCancel !== null) {
        inflightCancel.disarm = true
        inflightCancel.disarmSeq = disarmSeq
        return inflightCancel.promise
      }
      opts = { disarm: true, seq: disarmSeq }
    } else {
      if (pendingDisarmSeq > 0 && pendingDisarmSeq === modeSeq) {
        effectiveDisarm = true
        effectiveDisarmSeq = pendingDisarmSeq
      }
      if (inflightCancel !== null) {
        if (effectiveDisarm) {
          inflightCancel.disarm = true
          inflightCancel.disarmSeq = effectiveDisarmSeq
        }
        // Coalesce concurrent automatic cancellation requests into the active operation.
        return inflightCancel.promise
      }
    }

    const hadActive = state === 'countdown' || state === 'fired' || osScheduleState !== 'none'
    if (!hadActive) {
      if (effectiveDisarm && mode !== 'off') {
        mode = 'off'
        pendingDisarmSeq = 0
      }
      return Promise.resolve({ ok: false, status: 200 })
    }

    // Invalidate any not-yet-spawned scheduling op or local countdown timer immediately.
    const cancelGeneration = ++countdownToken
    clearTimers()
    abortPendingResolves()

    const op = {
      disarm: effectiveDisarm,
      disarmSeq: effectiveDisarmSeq,
      generation: cancelGeneration,
      promise: null,
    }
    pendingControlOps += 1

    const finalizeSuccess = (usedOsAbort, wasPendingOnly) => {
      // Only reset countdown fields if no newer countdown generation superseded us.
      if (countdownToken === op.generation) {
        resetCountdownState()
      }
      if (op.disarm && op.disarmSeq === modeSeq) {
        mode = 'off'
        pendingDisarmSeq = 0
        syncBatchAfterDisarm()
      }
      if (op.disarm) {
        if (wasPendingOnly) log(`已取消待执行的${prevLabel}，模式已关闭`)
        else log(`已取消${prevLabel}${usedOsAbort ? '（shutdown /a）' : ''}，模式已关闭`)
      } else {
        if (wasPendingOnly) log(`已取消待执行的${prevLabel}，模式保持开启`)
        else log(`已取消本次${prevLabel}${usedOsAbort ? '（shutdown /a）' : ''}，模式保持开启`)
      }
      if (disposed && osScheduleState === 'none') {
        disposeList(recoveryRouteDisposers)
      }
      return { ok: true, status: 200 }
    }

    const runCancel = () => enqueueCommand(async () => {
      if (localExecState === 'dispatched') {
        const msg = `${prevLabel}指令已发出并正在执行，无法取消`
        log(msg)
        return { ok: false, status: 409, error: msg }
      }

      if (osScheduleState === 'none') {
        return finalizeSuccess(false, false)
      }

      if (osScheduleState !== 'scheduled' && osScheduleState !== 'uncertain') {
        // The pending scheduling command was skipped before spawn or failed — no OS shutdown exists.
        osScheduleState = 'none'
        osScheduleExecutable = null
        return finalizeSuccess(false, true)
      }

      const prevOsState = osScheduleState
      const survivingAtAbortStart = activeOsSchedule
      const prevMarginSec = prevSnapshot ? prevSnapshot.marginSec : cfg.marginSec
      const remainingToOsMs = prevDeadline > 0 ? Math.max(0, (prevDeadline + prevMarginSec * 1000) - now()) : 0
      const abortTimeoutMs = remainingToOsMs > 0
        ? Math.min(osCommandTimeoutMs, Math.max(1000, Math.floor(remainingToOsMs * 0.6)))
        : osCommandTimeoutMs
      // Reuse the exact executable that succeeded when scheduling `/s` or `/r` (including bare fallback)
      // so cancellation never stalls on resolver timeouts or stale historical paths.
      const res = await runCommand('shutdown', ['/a'], {
        fixedExecutable: osScheduleExecutable || 'shutdown',
        timeoutMs: abortTimeoutMs,
        killConfirmMs: osKillConfirmMs,
      })
      if (res.timedOut && !res.exited && res.handle) {
        trackSurvivingAbortHandle(res.handle)
      }

      const restoreOnAbortFailure = (msg) => {
        // Keep countdown/fired state and cancel control visible so the user can retry!
        osScheduleState = (survivingAtAbortStart && survivingAtAbortStart.settledOk) ? 'scheduled' : prevOsState
        if (countdownToken === op.generation) {
          const ambiguousLateSubmission = survivingAtAbortStart !== null
          const snapCountdownSec = prevSnapshot ? prevSnapshot.countdownSec : cfg.countdownSec
          // When submission time is unknown (surviving `/s` settled mid-abort or is still alive),
          // the real Windows countdown may have started as late as `settledAt` (or `now()`),
          // even when `prevDeadline` has not expired yet. Always extend `deadline` to cover a full
          // Windows countdown measured from confirmed process exit so readiness monitoring stays active (AW-11).
          const lateBaseAt = ambiguousLateSubmission
            ? ((survivingAtAbortStart.settledAt && survivingAtAbortStart.settledAt > 0) ? survivingAtAbortStart.settledAt : now())
            : 0
          const restoredDeadline = ambiguousLateSubmission
            ? Math.max(prevDeadline || 0, lateBaseAt + snapCountdownSec * 1000)
            : prevDeadline
          state = (ambiguousLateSubmission || prevState === 'idle') ? 'countdown' : prevState
          countdownMode = prevMode
          countdownSnapshot = prevSnapshot
          deadline = restoredDeadline
          if (state === 'countdown' && deadline > 0) {
            if (!disposed) startOsMonitor(op.generation, prevLabel)
            scheduleOsFiredTimer(op.generation, prevLabel, deadline + (prevMarginSec + 5) * 1000)
          }
        }
        setLastError('cancel', msg)
        return { ok: false, status: 500, error: msg }
      }

      const abortConfirmedClear = res.ok || isNoShutdownInProgress(res.outcome)
      if (!abortConfirmedClear) {
        return restoreOnAbortFailure(
          `取消系统${prevLabel}失败（${res.error || 'shutdown /a 失败'}），请重试或手动运行 shutdown /a`
        )
      }

      // Even if Windows returned 0 or 1116, a still-running `/s` or `/r` process could submit its own
      // shutdown afterward (exit 0 is machine-wide and may have cancelled an unrelated process's schedule — AW-01).
      // Keep recovery state active until the surviving process is confirmed dead and verified by a final `/a`.
      if (activeOsSchedule !== null) {
        const retryTerm = await tryTerminateHandle(activeOsSchedule.handle, osKillConfirmMs)
        if (!retryTerm || !retryTerm.exited) {
          return restoreOnAbortFailure(
            res.ok
              ? `系统已执行一次取消，但原计划进程仍在运行且未能终止，可能稍后仍会触发${prevLabel}；请等待其退出后重试取消或手动运行 shutdown /a`
              : `系统当前返回无待执行${prevLabel}（1116），但原计划进程仍在运行且未能终止，可能稍后仍会触发；请重试取消或手动运行 shutdown /a`
          )
        }
        activeOsSchedule = null
      }
      if (survivingAtAbortStart !== null) {
        // The surviving scheduling process exited during or right after the first `/a`; run one final
        // verification `/a` now that it is confirmed dead so a last-instant schedule cannot slip through (T1, AW-01).
        const verifyRes = await runCommand('shutdown', ['/a'], {
          fixedExecutable: osScheduleExecutable || 'shutdown',
          timeoutMs: abortTimeoutMs,
          killConfirmMs: osKillConfirmMs,
        })
        if (verifyRes.timedOut && !verifyRes.exited && verifyRes.handle) {
          trackSurvivingAbortHandle(verifyRes.handle)
        }
        if (!verifyRes.ok && !isNoShutdownInProgress(verifyRes.outcome)) {
          return restoreOnAbortFailure(
            `取消系统${prevLabel}失败（${verifyRes.error || 'shutdown /a 失败'}），请重试或手动运行 shutdown /a`
          )
        }
        survivingAtAbortStart.reconciledAfterExit = true
      }

      if (!res.ok) {
        log(`系统当前已无待执行的${prevLabel}（shutdown /a 返回 ${ERROR_NO_SHUTDOWN_IN_PROGRESS}），已自动同步清除状态`)
      }
      osScheduleState = 'none'
      osScheduleExecutable = null
      lastError = null
      return finalizeSuccess(true, false)
    })

    op.promise = runCancel().finally(() => {
      if (inflightCancel === op) inflightCancel = null
      pendingControlOps -= 1
      flushPendingCompletionIfSettled()
    })
    inflightCancel = op
    return op.promise
  }

  /**
   * Switch power mode without erasing errors recorded for the current batch.
   * Rejects with 409 if an irreversible local action is currently executing.
   */
  async function setMode(nextMode, preAssignedSeq) {
    if (!VALID_MODES.has(nextMode)) return { ok: false, status: 400, error: 'invalid mode' }
    if (localExecState === 'dispatched') {
      const label = MODE_LABELS[countdownMode || mode] || '电源操作'
      return { ok: false, status: 409, error: `${label}指令已发出并正在执行，无法切换模式` }
    }

    // Assign arrival sequence up front (`controlSeq`, reserved at route entry before body read for `/arm` — AW-04)
    // independently from committed intent (`modeSeq`):
    // - If a strictly newer intent already committed while this request's body was streaming, yield immediately.
    // - Rejected `/arm` (HTTP 409) never mutates `modeSeq`, so it cannot invalidate an in-flight disarm (V1).
    // - Competing eligible `/arm` requests waiting on the same surviving `/a` resolve strictly by arrival order
    //   (`myModeSeq > modeSeq` commits; `myModeSeq < modeSeq` yields), ensuring latest-request-wins (W1).
    const myModeSeq = (typeof preAssignedSeq === 'number') ? preAssignedSeq : ++controlSeq
    if (myModeSeq < modeSeq) {
      return { ok: true, status: 200, mode }
    }

    if ((nextMode === 'shutdown' || nextMode === 'restart') && (survivingAbortHandles.size > 0 || activeOsSchedule !== null)) {
      pendingControlOps += 1
      try {
        if (survivingAbortHandles.size > 0) {
          await reapSurvivingAbortHandles()
        }
        if (activeOsSchedule !== null) {
          const term = await tryTerminateHandle(activeOsSchedule.handle, osKillConfirmMs)
          if (term && term.exited) {
            activeOsSchedule = null
          }
        }
      } finally {
        pendingControlOps -= 1
      }
      if (disposed) {
        return { ok: false, status: 503, error: 'plugin disposed' }
      }
      if (survivingAbortHandles.size > 0) {
        const label = MODE_LABELS[nextMode] || nextMode
        const msg = `之前超时的 shutdown /a 进程仍在运行（共 ${survivingAbortHandles.size} 个）且未能终止，为避免误取消新计划暂无法开启系统${label}；请等待该进程退出后重试`
        setLastError('schedule', msg)
        flushPendingCompletionIfSettled()
        return { ok: false, status: 409, error: msg }
      }
      if (activeOsSchedule !== null) {
        const label = MODE_LABELS[nextMode] || nextMode
        const msg = `原超时的系统计划进程仍在运行且未能终止，暂无法开启新的系统${label}；请等待其退出并完成取消后重试`
        setLastError('schedule', msg)
        flushPendingCompletionIfSettled()
        return { ok: false, status: 409, error: msg }
      }
      if (myModeSeq < modeSeq) {
        // A strictly newer request already committed while we were reaping; yield to it.
        flushPendingCompletionIfSettled()
        return { ok: true, status: 200, mode }
      }
    }

    if (myModeSeq > modeSeq) {
      modeSeq = myModeSeq
    }
    if (nextMode === 'off') {
      if (myModeSeq === modeSeq) {
        pendingDisarmSeq = myModeSeq
        pendingCompletionCheck = false
        clearCompletionRetry()
      }
    } else if (myModeSeq === modeSeq) {
      // Explicit mode selection supersedes any prior failed disarm intent.
      pendingDisarmSeq = 0
    }

    pendingControlOps += 1
    try {
      if (nextMode === mode && state === 'idle' && osScheduleState === 'none' && inflightCancel === null) {
        return { ok: true, status: 200, mode }
      }
      if (state !== 'idle' || osScheduleState !== 'none' || inflightCancel !== null) {
        const cancelled = await cancelCountdown({ disarm: nextMode === 'off', seq: myModeSeq })
        if (!cancelled.ok) {
          return {
            ok: false,
            status: cancelled.status || 500,
            error: cancelled.error || 'failed to cancel active countdown',
          }
        }
      }
      // Only apply mode if no newer setMode/disarm request superseded this one while awaiting.
      if (myModeSeq === modeSeq) {
        const prevMode = mode
        mode = nextMode
        lastSkip = null
        if (nextMode === 'off') {
          syncBatchAfterDisarm()
        } else if (prevMode === 'off') {
          // Arming from `off` establishes a fresh activity baseline (H4):
          // never carry stale completion eligibility across a prior registry failure.
          clearCompletionRetry()
          pendingCompletionCheck = false
          const snap = readAgents()
          if (snap.ok) {
            batchActive = countActive(snap.list) > 0
            if (!batchActive) errored = new Set()
          } else {
            batchActive = false
            errored = new Set()
          }
        } else {
          const snap = readAgents()
          if (snap.ok) {
            if (countActive(snap.list) > 0) {
              clearCompletionRetry()
              batchActive = true
            } else if (!pendingCompletionCheck) {
              batchActive = false
            }
          }
        }
        log(mode === 'off'
          ? '已关闭任务完成后自动电源操作'
          : `已开启：任务完成后${MODE_LABELS[mode]}`)
      }
      return { ok: true, status: 200, mode }
    } finally {
      pendingControlOps -= 1
      flushPendingCompletionIfSettled()
    }
  }

  function cancelCountdownForBatchError(reasonPrefix) {
    const targetMode = countdownMode || mode
    const label = MODE_LABELS[targetMode] || targetMode
    log(`${reasonPrefix}（共 ${errored.size} 个），正在取消自动${label}（模式保持开启）`)
    const cancelPromise = cancelCountdown({ disarm: false })
    const expectedToken = countdownToken
    const expectedModeSeq = modeSeq
    return cancelPromise.then((result) => {
      if (!disposed && result && result.ok && countdownToken === expectedToken && modeSeq === expectedModeSeq && !batchActive && mode !== 'off') {
        lastSkip = {
          at: now(),
          reason: `${reasonPrefix}（共 ${errored.size} 个），已跳过自动${label}（模式保持开启）`,
        }
        log(lastSkip.reason)
      }
      return result
    })
  }

  function validateAndApplyConfig(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: 'request body must be a JSON object' }
    }
    const keys = Object.keys(patch)
    if (keys.length === 0) {
      return { ok: false, error: 'config patch must not be empty' }
    }
    const allowed = new Set(['onlyOnSuccess', 'countdownSec'])
    for (const k of keys) {
      if (!allowed.has(k)) {
        return { ok: false, error: `unsupported config field: ${k}` }
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'onlyOnSuccess') && typeof patch.onlyOnSuccess !== 'boolean') {
      return { ok: false, error: 'onlyOnSuccess must be a boolean' }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'countdownSec')) {
      const v = patch.countdownSec
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 10 || v > 600) {
        return { ok: false, error: 'countdownSec must be an integer between 10 and 600' }
      }
    }

    let enabledOnlyOnSuccess = false
    if (Object.prototype.hasOwnProperty.call(patch, 'onlyOnSuccess') && patch.onlyOnSuccess !== cfg.onlyOnSuccess) {
      cfg.onlyOnSuccess = patch.onlyOnSuccess
      enabledOnlyOnSuccess = cfg.onlyOnSuccess === true
      log(`配置已更新：onlyOnSuccess=${cfg.onlyOnSuccess}`)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'countdownSec') && patch.countdownSec !== cfg.countdownSec) {
      cfg.countdownSec = patch.countdownSec
      log(`配置已更新：countdownSec=${cfg.countdownSec}`)
    }
    return { ok: true, enabledOnlyOnSuccess }
  }

  // ---------- events ----------
  coreDisposers.push(ctx.on('agent/status', (payload) => {
    if (disposed) return
    const agent = payload && payload.agent
    const status = payload && payload.status
    if (!agent) return
    if (status === 'running') {
      pendingCompletionCheck = false
      clearCompletionRetry()
      if (!batchActive) {
        errored = new Set()
        lastSkip = null
      }
      batchActive = true
      if (state === 'countdown' || osScheduleState !== 'none' || inflightCancel !== null) {
        if (inflightCancel === null) {
          log('倒计时期间新任务开始，自动取消倒计时（模式保持开启）')
        }
        void cancelCountdown({ disarm: false })
      }
      return
    }
    if (status !== 'idle') return
    tryCompleteBatch()
  }))

  coreDisposers.push(ctx.on('agent/error', (payload) => {
    if (disposed) return
    const agent = payload && payload.agent
    if (!agent || !isRoot(agent)) return
    errored.add(String(agent.id))
    log('root 会话出错:', String(agent.id))
    if (cfg.onlyOnSuccess && (state === 'countdown' || hasActiveOsSchedule())) {
      void cancelCountdownForBatchError('倒计时期间有 root 会话出错')
    }
  }))

  // ---------- HTTP routes & UI injection ----------
  if (webServer !== undefined) {
    const json = (res, status, body, extraHeaders) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      })
      res.end(JSON.stringify(body))
    }
    const text = (res, status, body, type, extraHeaders) => {
      res.writeHead(status, {
        'content-type': type || 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      })
      res.end(body)
    }
    const statePayload = () => {
      const snap = readAgents()
      return {
        armed: mode !== 'off',
        mode,
        countdownMode,
        state,
        osScheduleState,
        localExecState,
        pendingAbortHandleCount: survivingAbortHandles.size,
        deadline,
        countdownSec: cfg.countdownSec,
        onlyOnSuccess: cfg.onlyOnSuccess,
        agentsAvailable: snap.ok,
        activeCount: snap.ok ? countActive(snap.list) : -1,
        rootCount: snap.ok ? countRoots(snap.list) : -1,
        erroredCount: errored.size,
        lastSkip,
        lastError,
      }
    }

    // Recovery routes (/state and /cancel) stay alive if disposal abort fails.
    recoveryRouteDisposers.push(webServer.register({
      kind: 'exact',
      path: BASE + '/state',
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return json(res, 405, { error: 'method not allowed' }, { allow: 'GET, HEAD' })
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end()
          return
        }
        json(res, 200, statePayload())
      },
    }))

    recoveryRouteDisposers.push(webServer.register({
      kind: 'exact',
      path: BASE + '/cancel',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
        if (!isOriginAllowed(req, cfg.trustedOrigins)) return json(res, 403, { error: 'origin rejected' })
        const result = await cancelCountdown({ disarm: true })
        const httpStatus = result.status || (result.ok ? 200 : 500)
        if (!result.ok && result.error) {
          return json(res, httpStatus, { ok: false, error: result.error, ...statePayload() })
        }
        json(res, 200, { ok: result.ok, ...statePayload() })
      },
    }))

    coreDisposers.push(webServer.register({
      kind: 'exact',
      path: BASE + '/arm',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
        if (!isOriginAllowed(req, cfg.trustedOrigins)) return json(res, 403, { error: 'origin rejected' })
        // Reserve arrival sequence before awaiting body chunks so a later /disarm or /cancel
        // completing while this body streams cannot be overridden by an older /arm (AW-04).
        const arrivalSeq = ++controlSeq
        const parsed = await readJsonBody(req)
        if (parsed.error === 'too_large') return json(res, 413, { error: 'payload too large' })
        if (parsed.error) return json(res, 400, { error: 'invalid json body' })

        let requested
        if (parsed.empty) {
          // Legacy empty-body (0 bytes) POST /arm defaults to shutdown.
          requested = 'shutdown'
        } else {
          const keys = Object.keys(parsed.value)
          if (keys.length !== 1 || keys[0] !== 'mode' || typeof parsed.value.mode !== 'string') {
            return json(res, 400, { error: 'body must be { "mode": "shutdown" | "restart" | "sleep" | "hibernate" | "lock" | "screenoff" }' })
          }
          requested = parsed.value.mode
        }

        if (!ARMABLE_MODES.has(requested)) {
          return json(res, 400, { error: 'invalid mode' })
        }
        const changed = await setMode(requested, arrivalSeq)
        if (!changed.ok) {
          return json(res, changed.status || 500, { ok: false, error: changed.error, ...statePayload() })
        }
        json(res, 200, { ok: true, ...statePayload() })
      },
    }))

    coreDisposers.push(webServer.register({
      kind: 'exact',
      path: BASE + '/disarm',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
        if (!isOriginAllowed(req, cfg.trustedOrigins)) return json(res, 403, { error: 'origin rejected' })
        const changed = await setMode('off')
        if (!changed.ok) {
          return json(res, changed.status || 500, { ok: false, error: changed.error, ...statePayload() })
        }
        json(res, 200, { ok: true, ...statePayload() })
      },
    }))

    coreDisposers.push(webServer.register({
      kind: 'exact',
      path: BASE + '/config',
      handler: async (req, res) => {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
        if (!isOriginAllowed(req, cfg.trustedOrigins)) return json(res, 403, { error: 'origin rejected' })
        const parsed = await readJsonBody(req)
        if (parsed.error === 'too_large') return json(res, 413, { error: 'payload too large' })
        if (parsed.error || parsed.empty) return json(res, 400, { error: 'invalid json body' })
        const result = validateAndApplyConfig(parsed.value)
        if (!result.ok) return json(res, 400, { error: result.error })
        if (result.enabledOnlyOnSuccess && errored.size > 0 && (state === 'countdown' || hasActiveOsSchedule() || localExecState === 'dispatched')) {
          const cancelled = await cancelCountdownForBatchError('已启用「仅全部成功时执行」且本批次有 root 会话出错')
          if (!cancelled.ok) {
            const httpStatus = cancelled.status || 500
            return json(res, httpStatus, { ok: false, error: cancelled.error, ...statePayload() })
          }
        }
        json(res, 200, { ok: true, ...statePayload() })
      },
    }))

    coreDisposers.push(webServer.register({
      kind: 'exact',
      path: UI_SCRIPT_SRC,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return text(res, 405, 'method not allowed', 'text/plain; charset=utf-8', { allow: 'GET, HEAD' })
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
          res.end()
          return
        }
        text(res, 200, UI_JS, 'text/javascript; charset=utf-8')
      },
    }))

    // Primary injection path for DSH 0.4.x (Desktop `dsh-app://app` & Web static server).
    coreDisposers.push(ctx.on('webserver/index-inject', (table) => {
      if (!Array.isArray(table)) return
      if (table.some((row) => row && row.kind === 'script-src' && row.src === UI_SCRIPT_SRC)) return
      table.push({
        kind: 'script-src',
        placement: 'body',
        src: UI_SCRIPT_SRC,
      })
    }))

    // Fallback injection path for older DSH Web servers without `webserver/index-inject`.
    if (typeof webServer.tapIndex === 'function') {
      coreDisposers.push(webServer.tapIndex((html) => {
        if (html.includes(UI_SCRIPT_SRC) || html.includes('dsh-afterwork')) return html
        const tag = '<script defer src="' + UI_SCRIPT_SRC + '"></script>'
        return html.includes('</body>') ? html.replace('</body>', tag + '</body>') : html + tag
      }))
    }

    log('HTTP 路由与 UI 注入已注册（支持 webserver/index-inject + tapIndex）')
  }

  log(
    `插件已挂载：root 会话 ${initialSnap.ok ? countRoots(initialSnap.list) : '?'} 个，` +
    `活跃会话 ${initialSnap.ok ? countActive(initialSnap.list) : '?'} 个（模式默认关闭，在左侧工作区上方菜单开启）`
  )

  return async () => {
    disposed = true
    pendingCompletionCheck = false
    clearCompletionRetry()
    clearTimers()
    clearLocalWatchdog()
    abortPendingResolves()
    // Immediately stop listening to agent events, index injection, and non-recovery routes.
    disposeList(coreDisposers)

    if (state === 'countdown' || osScheduleState !== 'none' || inflightCancel !== null) {
      const result = await cancelCountdown({ disarm: true })
      if (!result.ok && result.error && (osScheduleState === 'scheduled' || osScheduleState === 'uncertain')) {
        // Keep /state and /cancel alive so open UI can still retry; surface failure to host.
        log('[CRITICAL] 插件卸载时取消系统关机/重启失败，请立即在界面重试取消或在终端执行 `shutdown /a`！')
        throw new Error(`dsh-afterwork dispose failed: ${result.error}`)
      }
      await commandChain
    } else if (localExecState === 'dispatched' && activeLocalHandle !== null) {
      let settled = false
      const waitDone = commandChain.then(() => { settled = true })
      let waitTimer = null
      await Promise.race([
        waitDone,
        new Promise((resolve) => {
          waitTimer = scheduleTimeout(resolve, disposeLocalWaitMs)
        }),
      ])
      clearTimer(waitTimer)
      if (!settled) {
        const term = await tryTerminateHandle(activeLocalHandle, disposeLocalWaitMs)
        log(term.ok
          ? (term.exited
            ? '插件卸载时本地电源命令已退出，继续卸载'
            : `插件卸载时本地电源命令仍在运行，已尝试通过 ${term.method}() 终止进程并继续卸载`)
          : `插件卸载时本地电源命令仍在运行且终止失败（${term.error}），已停止等待并继续卸载`)
      }
      activeLocalHandle = null
      activeLocalTermPromise = null
      localExecState = 'none'
      resetCountdownState()
    } else {
      await commandChain
      localExecState = 'none'
      resetCountdownState()
    }

    if (survivingAbortHandles.size > 0) {
      await reapSurvivingAbortHandles(disposeLocalWaitMs)
      if (survivingAbortHandles.size > 0) {
        log(`[WARN] 插件卸载时仍有 ${survivingAbortHandles.size} 个残留 shutdown /a 进程未退出，已保留宿主级跟踪状态以阻止重载后误下发新计划`)
      }
    }

    disposeList(recoveryRouteDisposers)
  }
}

module.exports = {
  name: 'dsh-afterwork',
  inject: ['agents', 'subprocess', 'webServer'],
  apply(ctx, rawConfig) {
    return applyPlugin(ctx, rawConfig)
  },
  _applyWithOptions: applyPlugin,
}
