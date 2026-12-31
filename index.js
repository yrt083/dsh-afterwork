/**
 * dsh-afterwork — Automated Windows power actions after DeepSeek Harness tasks complete
 * 下班助手：任务完成后自动关机 / 重启 / 睡眠 / 休眠 / 锁屏（DeepSeek Harness 0.4.x 桌面版与 Web 版插件）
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
const ARMABLE_MODES = new Set(['shutdown', 'restart', 'sleep', 'hibernate', 'lock'])
const VALID_MODES = new Set(['off', 'shutdown', 'restart', 'sleep', 'hibernate', 'lock'])
const MODE_LABELS = {
  off: '未开启',
  shutdown: '关机',
  restart: '重启',
  sleep: '睡眠',
  hibernate: '休眠',
  lock: '锁屏',
}
// Use .NET Application.SetSuspendState(PowerState.Suspend) instead of `rundll32 powrprof.dll,SetSuspendState`:
// rundll32 passes an HWND as the first argument (bHibernate), which triggers hibernation when hibernation is enabled.
const SLEEP_PS_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  "if (-not [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)) { [Console]::Error.WriteLine('SetSuspendState returned false'); exit 1 }",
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
    cmd: 'rundll32',
    args: ['user32.dll,LockWorkStation'],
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

/** Normalize initial plugin config from cordis.patch.yml (no schema dependency). */
function normalizeConfig(raw) {
  const c = (raw && typeof raw === 'object') ? raw : {}
  return {
    /** GUI countdown seconds before power action executes. */
    countdownSec: clampInt(c.countdownSec, 60, 10, 600),
    /** Extra seconds added to OS `shutdown /t` command (startup slack). */
    marginSec: clampInt(c.marginSec, 5, 0, 60),
    /** Only run power action when the batch had no root agent/error. */
    onlyOnSuccess: c.onlyOnSuccess !== false,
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

function isOriginAllowed(req) {
  const origin = req && req.headers ? req.headers.origin : undefined
  if (origin === undefined) return true
  if (origin === 'dsh-app://app') return true
  try {
    const u = new URL(origin)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]'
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

function disposeList(list) {
  while (list.length > 0) {
    const d = list.pop()
    try { if (typeof d === 'function') d() } catch { /* ignore */ }
  }
}

function applyPlugin(ctx, rawConfig, runtimeOpts) {
  const platform = (runtimeOpts && runtimeOpts.platform) || process.platform
  const disposeLocalWaitMs = clampInt(runtimeOpts && runtimeOpts.disposeLocalWaitMs, 3000, 0, 30000)
  const localWatchdogTicks = clampInt(runtimeOpts && runtimeOpts.localWatchdogTicks, 60, 1, 600)
  const localWatchdogIntervalMs = clampInt(runtimeOpts && runtimeOpts.localWatchdogIntervalMs, 1000, 10, 60000)
  const localKillConfirmMs = clampInt(runtimeOpts && runtimeOpts.localKillConfirmMs, 5000, 10, 60000)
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
  let mode = 'off'                  // 'off' | 'shutdown' | 'restart' | 'sleep' | 'hibernate' | 'lock'
  let state = 'idle'                // 'idle' | 'countdown' | 'fired'
  let countdownMode = null          // mode currently counting down / fired
  let osScheduleState = 'none'      // 'none' | 'pending' | 'scheduled'
  let osScheduleExecutable = null   // exact argv[0] that succeeded for the active OS schedule
  let localExecState = 'none'       // 'none' | 'dispatched' (irreversible sleep/hibernate/lock spawned)
  let countdownToken = 0            // incremented on every countdown start/cancel to invalidate stale ops
  let modeSeq = 0                   // latest explicit mode-change / disarm intent sequence
  let batchActive = initialSnap.ok && countActive(initialSnap.list) > 0
  let pendingCompletionCheck = false
  let pendingControlOps = 0         // outstanding cancel / setMode operations
  let inflightCancel = null         // coalesced active cancelCountdown operation
  let errored = new Set()           // root agent ids that errored in the current batch
  let deadline = 0
  let actionTimer = null
  let firedTimer = null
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
    if (ref === null) return
    try {
      if (typeof ref === 'function') ref()
      else clearTimeout(ref)
    } catch { /* ignore */ }
  }

  function scheduleTimeout(fn, ms) {
    if (typeof ctx.setTimeout === 'function') {
      return ctx.setTimeout(fn, ms)
    }
    return setTimeout(fn, ms)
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
        at: Date.now(),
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

    if (shouldAbortBeforeSpawn && shouldAbortBeforeSpawn()) {
      return { ok: false, skipped: true }
    }

    let argv = [fixedExecutable || command, ...args]
    if (!fixedExecutable) {
      try {
        const resolvePromise = Promise.resolve().then(() => subprocess.resolveExecutable(command))
        resolvePromise.catch(() => {})
        let exe
        if (shouldAbortBeforeSpawn) {
          let aborter = null
          const aborted = new Promise((resolve) => {
            aborter = () => resolve(ABORT_RESOLVE)
            pendingResolveAborters.add(aborter)
          })
          try {
            exe = await Promise.race([resolvePromise, aborted])
          } finally {
            pendingResolveAborters.delete(aborter)
          }
          if (exe === ABORT_RESOLVE) {
            return { ok: false, skipped: true }
          }
        } else {
          exe = await resolvePromise
        }
        if (typeof exe === 'string' && exe.length > 0) {
          argv = [exe, ...args]
        }
      } catch { /* fall back to bare command name on PATH */ }
    }

    if (shouldAbortBeforeSpawn && shouldAbortBeforeSpawn()) {
      return { ok: false, skipped: true }
    }

    try {
      if (onBeforeSpawn) onBeforeSpawn()
      const handle = subprocess.spawn({
        argv,
        cwd: defaultCwd(),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
        graceMs: 15000,
      })
      if (onSpawned) onSpawned(handle)
      try {
        const outcome = await handle.done
        log(`${command} 进程退出:`, JSON.stringify(outcome))
        if (isOutcomeOk(outcome)) return { ok: true, outcome, executable: argv[0] }
        return { ok: false, outcome, executable: argv[0], error: formatOutcomeError(command, outcome) }
      } finally {
        if (onSettled) onSettled(handle)
      }
    } catch (err) {
      const msg = formatOutcomeError(command, null, err)
      log(msg)
      return { ok: false, executable: argv[0], error: msg }
    }
  }

  function clearTimers() {
    clearTimer(actionTimer)
    actionTimer = null
    clearTimer(firedTimer)
    firedTimer = null
  }

  function resetCountdownState() {
    state = 'idle'
    countdownMode = null
    deadline = 0
    clearTimers()
  }

  function setLastError(op, message) {
    lastError = { at: Date.now(), op, message }
    log(`[error:${op}]`, message)
  }

  function startCountdown() {
    if (disposed || state !== 'idle' || mode === 'off') return
    const targetMode = mode
    const label = MODE_LABELS[targetMode] || targetMode
    countdownToken += 1
    const token = countdownToken
    state = 'countdown'
    countdownMode = targetMode
    lastError = null
    deadline = Date.now() + cfg.countdownSec * 1000
    log(`★ 全部任务完成 → ${cfg.countdownSec} 秒后执行：${label}（可在界面取消）`)

    if (targetMode === 'shutdown' || targetMode === 'restart') {
      osScheduleState = 'pending'
      const flag = targetMode === 'restart' ? '/r' : '/s'
      const totalSec = cfg.countdownSec + cfg.marginSec

      void enqueueCommand(async () => {
        let blockReason = null
        const res = await runCommand('shutdown', [flag, '/t', String(totalSec)], {
          shouldAbortBeforeSpawn: () => {
            const check = checkReadyBeforeSpawn(token)
            if (!check.ok) {
              blockReason = check.reason
              return true
            }
            return false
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

        const remainMs = Math.max(1000, (deadline - Date.now()) + (cfg.marginSec + 5) * 1000)
        firedTimer = scheduleTimeout(() => {
          if (disposed || token !== countdownToken) return
          state = 'fired'
          log(`系统${label}指令已生效（无法取消）`)
        }, remainMs)
      })
      return
    }

    // Sleep, hibernate, and lock execute only when the countdown reaches 0 (100% cancellable until spawn).
    osScheduleState = 'none'
    localExecState = 'none'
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
    }, cfg.countdownSec * 1000)
  }

  function tryCompleteBatch() {
    if (disposed) return
    const snap = readAgents()
    if (!snap.ok) return
    if (countActive(snap.list) > 0) return
    if (!batchActive) return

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
        at: Date.now(),
        reason: `本批次有 ${errored.size} 个会话出错，已跳过自动${label}（模式保持开启）`,
      }
      log(lastSkip.reason)
      return
    }
    startCountdown()
  }

  function syncBatchAfterDisarm() {
    pendingCompletionCheck = false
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
   * Rejects cancellation with status 409 if an irreversible local action (sleep/hibernate/lock)
   * has already been spawned.
   * @param {{ disarm?: boolean }} opts
   * @returns {Promise<{ ok: boolean, status?: number, error?: string }>}
   */
  function cancelCountdown(opts) {
    const shouldDisarm = !opts || opts.disarm !== false
    const prevState = state
    const prevMode = countdownMode || mode
    const prevDeadline = deadline
    const prevLabel = MODE_LABELS[prevMode] || '操作'

    if (localExecState === 'dispatched') {
      const msg = `${prevLabel}指令已发出并正在执行，无法取消`
      log(msg)
      return Promise.resolve({ ok: false, status: 409, error: msg })
    }

    if (shouldDisarm) {
      // Manual disarm synchronously cancels any deferred auto-rearm check.
      const disarmSeq = (opts && typeof opts.seq === 'number') ? opts.seq : ++modeSeq
      pendingCompletionCheck = false
      if (inflightCancel !== null) {
        inflightCancel.disarm = true
        inflightCancel.disarmSeq = disarmSeq
        return inflightCancel.promise
      }
      opts = { disarm: true, seq: disarmSeq }
    } else if (inflightCancel !== null) {
      // Coalesce concurrent automatic cancellation requests into the active operation.
      return inflightCancel.promise
    }

    const hadActive = state === 'countdown' || state === 'fired' || osScheduleState !== 'none'
    if (!hadActive) {
      if (shouldDisarm && mode !== 'off') {
        mode = 'off'
      }
      return Promise.resolve({ ok: false, status: 200 })
    }

    // Invalidate any not-yet-spawned scheduling op or local countdown timer immediately.
    const cancelGeneration = ++countdownToken
    clearTimers()
    abortPendingResolves()

    const op = {
      disarm: shouldDisarm,
      disarmSeq: shouldDisarm ? opts.seq : 0,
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

      if (osScheduleState !== 'scheduled') {
        // The pending scheduling command was skipped before spawn or failed — no OS shutdown exists.
        osScheduleState = 'none'
        osScheduleExecutable = null
        return finalizeSuccess(false, true)
      }

      // Reuse the exact executable that succeeded when scheduling `/s` or `/r` (including bare fallback)
      // so cancellation never stalls on resolver timeouts or stale historical paths.
      const res = await runCommand('shutdown', ['/a'], {
        fixedExecutable: osScheduleExecutable || 'shutdown',
      })
      if (!res.ok) {
        // Keep countdown/fired state and cancel control visible so the user can retry!
        osScheduleState = 'scheduled'
        if (countdownToken === op.generation) {
          state = prevState === 'idle' ? 'countdown' : prevState
          countdownMode = prevMode
          deadline = prevDeadline
        }
        const msg = `取消系统${prevLabel}失败（${res.error || 'shutdown /a 失败'}），请重试或手动运行 shutdown /a`
        setLastError('cancel', msg)
        return { ok: false, status: 500, error: msg }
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
  async function setMode(nextMode) {
    if (!VALID_MODES.has(nextMode)) return { ok: false, status: 400, error: 'invalid mode' }
    if (localExecState === 'dispatched') {
      const label = MODE_LABELS[countdownMode || mode] || '电源操作'
      return { ok: false, status: 409, error: `${label}指令已发出并正在执行，无法切换模式` }
    }

    const myModeSeq = ++modeSeq
    if (nextMode === 'off') {
      pendingCompletionCheck = false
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
        mode = nextMode
        lastSkip = null
        if (nextMode === 'off') {
          syncBatchAfterDisarm()
        } else {
          const snap = readAgents()
          if (snap.ok) {
            if (countActive(snap.list) > 0) {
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

    if (Object.prototype.hasOwnProperty.call(patch, 'onlyOnSuccess') && patch.onlyOnSuccess !== cfg.onlyOnSuccess) {
      cfg.onlyOnSuccess = patch.onlyOnSuccess
      log(`配置已更新：onlyOnSuccess=${cfg.onlyOnSuccess}`)
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'countdownSec') && patch.countdownSec !== cfg.countdownSec) {
      cfg.countdownSec = patch.countdownSec
      log(`配置已更新：countdownSec=${cfg.countdownSec}`)
    }
    return { ok: true }
  }

  // ---------- events ----------
  coreDisposers.push(ctx.on('agent/status', (payload) => {
    if (disposed) return
    const agent = payload && payload.agent
    const status = payload && payload.status
    if (!agent) return
    if (status === 'running') {
      pendingCompletionCheck = false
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
    if (cfg.onlyOnSuccess && (state === 'countdown' || osScheduleState === 'pending' || osScheduleState === 'scheduled')) {
      const targetMode = countdownMode || mode
      const label = MODE_LABELS[targetMode] || targetMode
      log(`倒计时期间有 root 会话出错（共 ${errored.size} 个），正在取消自动${label}（模式保持开启）`)
      const cancelPromise = cancelCountdown({ disarm: false })
      const expectedToken = countdownToken
      const expectedModeSeq = modeSeq
      void cancelPromise.then((result) => {
        if (disposed || !result || !result.ok) return
        if (countdownToken !== expectedToken || modeSeq !== expectedModeSeq || batchActive || mode === 'off') return
        lastSkip = {
          at: Date.now(),
          reason: `倒计时期间有 root 会话出错（共 ${errored.size} 个），已跳过自动${label}（模式保持开启）`,
        }
        log(lastSkip.reason)
      }, () => { /* cancelCountdown never rejects */ })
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
        if (!isOriginAllowed(req)) return json(res, 403, { error: 'origin rejected' })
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
        if (!isOriginAllowed(req)) return json(res, 403, { error: 'origin rejected' })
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
            return json(res, 400, { error: 'body must be { "mode": "shutdown" | "restart" | "sleep" | "hibernate" | "lock" }' })
          }
          requested = parsed.value.mode
        }

        if (!ARMABLE_MODES.has(requested)) {
          return json(res, 400, { error: 'invalid mode' })
        }
        const changed = await setMode(requested)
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
        if (!isOriginAllowed(req)) return json(res, 403, { error: 'origin rejected' })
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
        if (!isOriginAllowed(req)) return json(res, 403, { error: 'origin rejected' })
        const parsed = await readJsonBody(req)
        if (parsed.error === 'too_large') return json(res, 413, { error: 'payload too large' })
        if (parsed.error || parsed.empty) return json(res, 400, { error: 'invalid json body' })
        const result = validateAndApplyConfig(parsed.value)
        if (!result.ok) return json(res, 400, { error: result.error })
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
    clearLocalWatchdog()
    abortPendingResolves()
    // Immediately stop listening to agent events, index injection, and non-recovery routes.
    disposeList(coreDisposers)

    if (state === 'countdown' || osScheduleState !== 'none' || inflightCancel !== null) {
      const result = await cancelCountdown({ disarm: true })
      if (!result.ok && result.error && osScheduleState === 'scheduled') {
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
