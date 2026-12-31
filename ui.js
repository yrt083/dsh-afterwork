/* global window, document, fetch, MutationObserver, ResizeObserver */
(function () {
  'use strict'
  // Only the current client can replace a running UI, including a legacy index injection.
  var owner = document.currentScript && document.currentScript.__dshAfterworkOwner
  if (owner) {
    if (owner.disposed || window.__dshAfterworkClient !== owner) return
    if (window.__dshAfterworkTeardown) window.__dshAfterworkTeardown()
    owner.teardown = teardown
  } else if (window.__dshAfterworkClient || window.__dshAfterworkLoaded) {
    return
  }
  window.__dshAfterworkLoaded = true

  var BASE = '/api/dsh-afterwork'
  var ENTRY_ATTR = 'data-dsh-aw-entry'
  var STYLE_ID = 'dsh-aw-styles'
  var POLL_TIMEOUT_MS = 4000
  var CONTROL_TIMEOUT_MS = 10000

  var MODES = [
    {
      id: 'shutdown',
      label: '完成后关机',
      shortLabel: '关机',
      desc: '全部任务完成后倒计时关闭计算机',
      icon: 'power',
    },
    {
      id: 'restart',
      label: '完成后重启',
      shortLabel: '重启',
      desc: '全部任务完成后倒计时重新启动',
      icon: 'restart',
    },
    {
      id: 'sleep',
      label: '完成后睡眠',
      shortLabel: '睡眠',
      desc: '全部任务完成后倒计时进入睡眠',
      icon: 'sleep',
    },
    {
      id: 'hibernate',
      label: '完成后休眠',
      shortLabel: '休眠',
      desc: '全部任务完成后保存状态并休眠',
      icon: 'moon',
    },
    {
      id: 'lock',
      label: '完成后锁屏',
      shortLabel: '锁屏',
      desc: '全部任务完成后锁定 Windows 屏幕',
      icon: 'lock',
    },
    {
      id: 'screenoff',
      label: '完成后息屏',
      shortLabel: '息屏',
      desc: '全部任务完成后关闭显示器，电脑继续运行',
      icon: 'monitor',
    },
    {
      id: 'off',
      label: '关闭自动操作',
      shortLabel: '关闭',
      desc: '任务完成后不执行任何电源操作',
      icon: 'off',
    },
  ]

  var MODE_MAP = {}
  for (var i = 0; i < MODES.length; i++) MODE_MAP[MODES[i].id] = MODES[i]

  var currentState = {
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
    activeCount: 0,
    rootCount: 0,
    erroredCount: 0,
    lastSkip: null,
    lastError: null,
  }

  var tornDown = false
  var styleEl = null
  var entryWrap = null
  var triggerBtn = null
  var glyphSpan = null
  var titleSpan = null
  var statusDot = null
  var menuEl = null
  var menuFooterEl = null
  var menuCountdownEl = null
  var menuErrEl = null
  var toastStackEl = null
  var bannerEl = null
  var bannerErrEl = null
  var noteEl = null
  var srAlertEl = null

  var noteTimer = null
  var attachTimer = null
  var pollInterval = null
  var bodyObserver = null
  var refBtnObserver = null
  var navResizeObserver = null
  var observedNav = null
  var observedRefBtn = null

  var stateSeq = 0
  var lastAppliedSeq = 0
  var activePollSeq = 0
  var pollInFlight = false
  var pollController = null
  var inflightControlCount = 0
  var activeControllers = []
  var lastAnnouncedKey = ''
  var lastAnnouncedError = ''
  var lastAnnouncedCountdownState = 'idle'
  var announcedMilestones = {}

  var TRANSIENT_NATIVE_CLASS_RE = /^(?:is-|has-)?(?:active|open|opened|expanded|selected|pressed|checked|current|focus|focused|hover|hovered|disabled)$|(?:^|[_-])(?:active|open|opened|expanded|selected|pressed|checked|focus|focused|hover|hovered|disabled)$/i

  function isOsPowerMode(m) {
    return m === 'shutdown' || m === 'restart'
  }

  function hasPendingOsSchedule(s) {
    var activeMode = (s.state === 'countdown' || s.state === 'fired') && s.countdownMode ? s.countdownMode : s.mode
    if (s.osScheduleState === 'scheduled' || s.osScheduleState === 'pending' || s.osScheduleState === 'uncertain') return true
    return (s.state === 'countdown' || s.state === 'fired') && isOsPowerMode(activeMode)
  }

  function shouldMirrorNativeClass(cls) {
    if (!cls || cls.indexOf('dsh-aw-') === 0) return false
    if (TRANSIENT_NATIVE_CLASS_RE.test(cls)) return false
    return true
  }

  var lastSkipShownAt = 0
  var lastErrorShownAt = 0
  var cancelFailureText = ''
  var pollFailureCount = 0
  var consecutive404Count = 0
  var menuOpen = false
  var isCollapsed = false
  var mirroredBtnClasses = []

  function createSvg(kind, size) {
    var s = size || 16
    var ns = 'http://www.w3.org/2000/svg'
    var svg = document.createElementNS(ns, 'svg')
    svg.setAttribute('width', String(s))
    svg.setAttribute('height', String(s))
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.8')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')

    function add(tag, attrs) {
      var el = document.createElementNS(ns, tag)
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) el.setAttribute(k, attrs[k])
      }
      svg.appendChild(el)
    }

    if (kind === 'power') {
      add('path', { d: 'M12 3v9' })
      add('path', { d: 'M18.36 6.64a9 9 0 1 1-12.73 0' })
    } else if (kind === 'restart') {
      add('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' })
      add('path', { d: 'M3 3v5h5' })
    } else if (kind === 'sleep') {
      add('path', { d: 'M4 12h7l-7 8h7' })
      add('path', { d: 'M14 4h6l-6 7h6' })
    } else if (kind === 'moon') {
      add('path', { d: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' })
    } else if (kind === 'lock') {
      add('rect', { x: '4', y: '11', width: '16', height: '10', rx: '2' })
      add('path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' })
    } else if (kind === 'monitor') {
      add('rect', { x: '3', y: '4', width: '18', height: '12', rx: '2' })
      add('path', { d: 'M8 20h8' })
      add('path', { d: 'M12 16v4' })
    } else if (kind === 'off') {
      add('circle', { cx: '12', cy: '12', r: '9' })
      add('path', { d: 'M5.6 5.6l12.8 12.8' })
    } else if (kind === 'check') {
      add('path', { d: 'M5 12.5l4.5 4.5L19 7.5' })
    }
    return svg
  }

  function makeEl(tag, cls, text) {
    var el = document.createElement(tag)
    if (cls) el.className = cls
    if (text !== undefined) el.textContent = text
    return el
  }

  function getAbortControllerCtor() {
    if (typeof window.AbortController === 'function') return window.AbortController
    if (typeof AbortController === 'function') return AbortController
    return null
  }

  function registerController(ctrl) {
    if (ctrl) activeControllers.push(ctrl)
  }

  function unregisterController(ctrl) {
    if (!ctrl) return
    var idx = activeControllers.indexOf(ctrl)
    if (idx !== -1) activeControllers.splice(idx, 1)
  }

  function abortControllerSafe(ctrl) {
    if (!ctrl) return
    try { if (typeof ctrl.abort === 'function') ctrl.abort() } catch (e) { /* ignore */ }
  }

  function fetchJsonWithTimeout(url, init, timeoutMs, opts) {
    var cfgOpts = opts || {}
    var Ctor = getAbortControllerCtor()
    var ctrl = Ctor ? new Ctor() : null
    var reqInit = Object.assign({}, init || {})
    if (ctrl && ctrl.signal) reqInit.signal = ctrl.signal
    registerController(ctrl)
    if (typeof cfgOpts.onCreated === 'function') cfgOpts.onCreated(ctrl)

    var settled = false
    var timedOut = false
    var timerId = null

    return new Promise(function (resolve, reject) {
      function finish(fn, val) {
        if (settled) return
        settled = true
        if (timerId !== null) {
          window.clearTimeout(timerId)
          timerId = null
        }
        unregisterController(ctrl)
        fn(val)
      }

      if (timeoutMs > 0) {
        timerId = window.setTimeout(function () {
          timerId = null
          timedOut = true
          abortControllerSafe(ctrl)
          var err = new Error('请求超时')
          err.timedOut = true
          finish(reject, err)
        }, timeoutMs)
      }

      if (ctrl && ctrl.signal && typeof ctrl.signal.addEventListener === 'function') {
        ctrl.signal.addEventListener('abort', function () {
          if (!timedOut) {
            var err = new Error('请求已中止')
            err.aborted = true
            finish(reject, err)
          }
        })
      }

      var reqPromise
      try {
        reqPromise = Promise.resolve(fetch(url, reqInit))
      } catch (syncErr) {
        finish(reject, syncErr)
        return
      }

      reqPromise.then(function (res) {
        if (settled) return
        if (!res) {
          finish(resolve, { ok: false, status: 0, data: null })
          return
        }
        if (res.status === 404 || (cfgOpts.skipErrorBody && !res.ok)) {
          finish(resolve, { ok: Boolean(res.ok), status: res.status, data: null })
          return
        }
        if (typeof res.json !== 'function') {
          finish(resolve, { ok: Boolean(res.ok), status: res.status, data: null })
          return
        }
        // Keep timeout & AbortController active through response-body consumption (R5).
        var jsonPromise
        try {
          jsonPromise = Promise.resolve(res.json())
        } catch (jsonSyncErr) {
          if (cfgOpts.requireValidJson) {
            finish(reject, jsonSyncErr)
            return
          }
          finish(resolve, { ok: Boolean(res.ok), status: res.status, data: null })
          return
        }
        jsonPromise.then(function (data) {
          finish(resolve, { ok: Boolean(res.ok), status: res.status, data: data })
        }, function (jsonErr) {
          if (timedOut) {
            var tErr = new Error('请求超时')
            tErr.timedOut = true
            finish(reject, tErr)
            return
          }
          if (cfgOpts.requireValidJson) {
            finish(reject, jsonErr)
            return
          }
          finish(resolve, { ok: Boolean(res.ok), status: res.status, data: null })
        })
      }, function (err) {
        if (timedOut) {
          var tErr = new Error('请求超时')
          tErr.timedOut = true
          finish(reject, tErr)
          return
        }
        finish(reject, err)
      })
    })
  }

  function postJson(endpoint, body) {
    var reqSeq = ++stateSeq
    inflightControlCount += 1
    var released = false
    function releaseControl() {
      if (released) return
      released = true
      inflightControlCount = Math.max(0, inflightControlCount - 1)
    }

    if (pollController) {
      var prevPoll = pollController
      pollController = null
      pollInFlight = false
      abortControllerSafe(prevPoll)
    }

    var init = { method: 'POST', headers: {} }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    return fetchJsonWithTimeout(BASE + endpoint, init, CONTROL_TIMEOUT_MS)
      .then(function (res) {
        releaseControl()
        return { ok: res.ok, status: res.status, data: res.data, reqSeq: reqSeq }
      })
      .catch(function (err) {
        releaseControl()
        return {
          ok: false,
          status: 0,
          data: null,
          reqSeq: reqSeq,
          aborted: Boolean(err && err.aborted),
          networkError: (err && err.timedOut) ? '请求超时' : (err && err.message ? err.message : '网络请求失败'),
        }
      })
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) {
      styleEl = document.getElementById(STYLE_ID)
      return
    }
    styleEl = document.createElement('style')
    styleEl.id = STYLE_ID
    styleEl.textContent = [
      '.dsh-aw-entry{position:relative;display:flex;flex-direction:column;min-width:0;}',
      ':where(.dsh-aw-trigger){display:flex;align-items:center;gap:var(--dsh-sidebar-label-gap,6px);width:100%;min-width:0;min-height:32px;padding:5px 9px;margin:0;',
      'box-sizing:border-box;border:0;border-inline:3px solid transparent;border-radius:var(--dsw-radius-md,8px);background:transparent;background-clip:padding-box;',
      'color:var(--dsw-alias-label-primary,inherit);font:inherit;line-height:22px;text-align:left;cursor:pointer;user-select:none;}',
      ':where(.dsh-aw-trigger):hover,:where(.dsh-aw-trigger)[aria-expanded="true"]{background-color:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}',
      ':where(.dsh-aw-trigger):focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d88ff));outline-offset:-2px;}',
      '.dsh-aw-trigger{user-select:none;}',
      '.dsh-aw-trigger.dsh-aw-armed .dsh-aw-glyph{color:var(--dsw-alias-state-warn-primary,#eab308);}',
      '.dsh-aw-trigger.dsh-aw-countdown .dsh-aw-glyph{color:var(--dsw-alias-state-error-primary,#ef4444);}',
      '.dsh-aw-glyph{flex:none;display:inline-flex;align-items:center;justify-content:center;color:currentColor;}',
      '.dsh-aw-title{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dsh-aw-dot{width:7px;height:7px;border-radius:999px;display:none;flex:none;margin-left:auto;}',
      '.dsh-aw-dot.on{display:inline-block;background:var(--dsw-alias-state-warn-primary,#eab308);box-shadow:0 0 0 2px rgba(234,179,8,.22);}',
      '.dsh-aw-dot.countdown{display:inline-block;background:var(--dsw-alias-state-error-primary,#ef4444);box-shadow:0 0 0 2px rgba(239,68,68,.25);}',
      '.dsh-aw-entry.dsh-aw-collapsed .dsh-aw-trigger{position:relative;width:36px;height:36px;min-height:36px;padding:0;border-inline:0;background-clip:border-box;justify-content:center;margin:0 auto;}',
      '.dsh-aw-entry.dsh-aw-collapsed .dsh-aw-title,.dsh-aw-entry.dsh-aw-collapsed .dsh-aw-dot{display:none;}',
      '.dsh-aw-entry.dsh-aw-collapsed .dsh-aw-trigger.dsh-aw-armed::after,',
      '.dsh-aw-entry.dsh-aw-collapsed .dsh-aw-trigger.dsh-aw-countdown::after{',
      'content:"";position:absolute;right:6px;top:6px;width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-state-warn-primary,#eab308);}',
      '.dsh-aw-entry.dsh-aw-collapsed .dsh-aw-trigger.dsh-aw-countdown::after{background:var(--dsw-alias-state-error-primary,#ef4444);}',

      '.dsh-aw-menu{position:fixed;z-index:2147483200;display:none;box-sizing:border-box;width:288px;max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);overflow-y:auto;overscroll-behavior:contain;',
      'padding:4px;border:0;border-radius:var(--dsw-radius-lg,12px);',
      'background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,rgba(24,24,28,.96)));',
      'backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));',
      '--dsw-elevation-stroke-color:var(--dsw-alias-border-l1,rgba(255,255,255,.12));',
      'box-shadow:var(--dsw-elevation-prominent,0 0 0 1px var(--dsw-alias-border-l2,rgba(255,255,255,.12)),var(--dsw-shadow-lv3,0 10px 30px rgba(0,0,0,.38)));',
      'color:var(--dsw-alias-label-primary,#f2f2f4);',
      'font-family:var(--dsw-font-family,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);font-size:13px;line-height:20px;}',
      '.dsh-aw-menu.open{display:block;}',
      '.dsh-aw-menu-hdr{padding:4px 8px 2px;font-size:11px;font-weight:500;line-height:16px;',
      'color:var(--dsw-alias-label-tertiary,rgba(160,160,175,.85));}',
      '.dsh-aw-item{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:6px 8px;margin:0;border:0;',
      'border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer;}',
      '.dsh-aw-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));}',
      '.dsh-aw-item.active{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,.18));}',
      '.dsh-aw-item:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d88ff));outline-offset:-2px;}',
      '.dsh-aw-item-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;',
      'color:var(--dsw-alias-menu-icon,currentColor);}',
      '.dsh-aw-item.active .dsh-aw-item-icon{color:var(--dsw-alias-state-warn-primary,#eab308);}',
      '.dsh-aw-item[data-mode="off"].active .dsh-aw-item-icon{color:var(--dsw-alias-label-secondary,currentColor);}',
      '.dsh-aw-item-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px;}',
      '.dsh-aw-item-label{font-size:13px;font-weight:400;line-height:20px;}',
      '.dsh-aw-item-desc{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,rgba(160,160,175,.8));}',
      '.dsh-aw-item-check{flex:none;width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;',
      'color:var(--dsw-alias-state-warn-primary,#eab308);visibility:hidden;}',
      '.dsh-aw-item.active .dsh-aw-item-check{visibility:visible;}',
      '.dsh-aw-item[data-mode="off"].active .dsh-aw-item-check{color:var(--dsw-alias-label-secondary,currentColor);}',
      '.dsh-aw-sep{height:0.5px;margin:3px 6px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.18));}',
      '.dsh-aw-toggle{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:34px;padding:6px 8px;border:0;',
      'border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer;}',
      '.dsh-aw-toggle:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));}',
      '.dsh-aw-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d88ff));outline-offset:-2px;}',
      '.dsh-aw-switch{position:relative;flex:none;width:30px;height:17px;border-radius:999px;',
      'background:var(--dsw-alias-border-l3,rgba(128,128,128,.35));transition:background-color .16s ease;}',
      '.dsh-aw-switch::after{content:"";position:absolute;left:2px;top:2px;width:13px;height:13px;border-radius:999px;',
      'background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform .16s ease;}',
      '.dsh-aw-toggle[aria-checked="true"] .dsh-aw-switch{background:var(--dsw-alias-state-business-primary,#3b82f6);}',
      '.dsh-aw-toggle[aria-checked="true"] .dsh-aw-switch::after{transform:translateX(13px);}',
      '.dsh-aw-menu-cd{display:none;margin:4px 4px 2px;padding:8px 10px;border-radius:var(--dsw-radius-md,8px);',
      'background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.3);}',
      '.dsh-aw-menu-cd.show{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.dsh-aw-menu-cd-text{font-size:12px;font-weight:600;color:var(--dsw-alias-state-error-primary,#ef4444);}',
      '.dsh-aw-menu-err{display:none;margin:4px 4px 2px;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);',
      'font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#ef4444);',
      'background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.28);}',
      '.dsh-aw-menu-err.show{display:block;}',
      '.dsh-aw-cancel-btn{flex:none;border:0;border-radius:var(--dsw-radius-sm,6px);padding:5px 10px;font:inherit;font-size:12px;font-weight:500;',
      'color:#fff;background:var(--dsw-alias-state-error-primary,#e5484d);cursor:pointer;}',
      '.dsh-aw-cancel-btn:hover{filter:brightness(1.08);}',
      '.dsh-aw-cancel-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d88ff));outline-offset:2px;}',
      '.dsh-aw-menu-foot{padding:4px 8px 2px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,rgba(160,160,175,.8));}',

      '.dsh-aw-toast-stack{position:fixed;bottom:16px;right:16px;z-index:2147483250;display:flex;flex-direction:column;gap:10px;width:324px;max-width:calc(100vw - 32px);pointer-events:none;}',
      '.dsh-aw-toast{position:relative;pointer-events:auto;display:none;box-sizing:border-box;width:100%;',
      'padding:14px 16px;border:0;border-radius:var(--dsw-radius-lg,12px);',
      'background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,rgba(20,20,25,.95)));',
      'backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));-webkit-backdrop-filter:var(--dsw-menu-backdrop-filter,blur(12px));',
      '--dsw-elevation-stroke-color:var(--dsw-alias-border-l1,rgba(255,255,255,.14));',
      'box-shadow:var(--dsw-elevation-prominent,0 0 0 1px var(--dsw-alias-border-l2,rgba(255,255,255,.14)),var(--dsw-shadow-lv3,0 10px 30px rgba(0,0,0,.42)));',
      'color:var(--dsw-alias-label-primary,#f2f2f4);',
      'font-family:var(--dsw-font-family,system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif);font-size:13px;line-height:1.45;}',
      '.dsh-aw-toast.show{display:block;}',
      '.dsh-aw-toast .t{font-weight:600;font-size:14px;margin-bottom:4px;}',
      '.dsh-aw-toast.warn .t{color:var(--dsw-alias-state-warn-primary,#eab308);}',
      '.dsh-aw-toast.danger .t{color:var(--dsw-alias-state-error-primary,#ef4444);}',
      '.dsh-aw-toast .b{color:var(--dsw-alias-label-secondary,rgba(200,200,210,.9));margin-bottom:8px;}',
      '.dsh-aw-toast-err{display:none;margin-bottom:10px;padding:6px 8px;border-radius:var(--dsw-radius-sm,6px);',
      'font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#ef4444);',
      'background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.28);}',
      '.dsh-aw-toast-err.show{display:block;}',
      '.dsh-aw-toast-actions{display:flex;align-items:center;gap:8px;}',
      '.dsh-aw-sr-only{position:fixed;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}',
    ].join('')
    document.head.appendChild(styleEl)
  }

  function isStaleControlResponse(res) {
    if (tornDown || !res || res.aborted) return true
    if (typeof res.reqSeq === 'number') {
      if (res.reqSeq < lastAppliedSeq) return true
      lastAppliedSeq = res.reqSeq
    }
    return false
  }

  function handleCancelClick() {
    cancelFailureText = ''
    return postJson('/cancel').then(function (res) {
      if (isStaleControlResponse(res)) return
      if (res.data && typeof res.data === 'object') {
        applyState(res.data, res.reqSeq)
      }
      if (!res.ok || (res.data && res.data.ok === false)) {
        var detail = (res.data && res.data.error) || res.networkError || ('HTTP ' + res.status)
        if (res.status === 409) {
          cancelFailureText = detail
        } else if (hasPendingOsSchedule(currentState)) {
          cancelFailureText = '取消失败：' + detail + '（请重试或在终端执行 shutdown /a）'
        } else {
          cancelFailureText = '取消失败：' + detail + '（请重试取消；若插件仍在运行，倒计时结束后可能继续执行）'
        }
        renderState()
      } else {
        cancelFailureText = ''
        renderState()
      }
    })
  }

  function focusMenuItem(el) {
    if (!el || typeof el.focus !== 'function') return
    el.focus()
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'nearest' }) } catch (e) { /* ignore */ }
    }
  }

  function getFocusableMenuItems() {
    if (!menuEl) return []
    var all = menuEl.querySelectorAll('.dsh-aw-item, .dsh-aw-toggle, .dsh-aw-cancel-btn')
    var out = []
    for (var i = 0; i < all.length; i++) {
      var el = all[i]
      if (el.classList.contains('dsh-aw-cancel-btn') && (!menuCountdownEl || !menuCountdownEl.classList.contains('show'))) {
        continue
      }
      out.push(el)
    }
    return out
  }

  function focusInitialMenuItem() {
    if (!menuEl) return
    var active = menuEl.querySelector('.dsh-aw-item.active')
    if (active) {
      focusMenuItem(active)
      return
    }
    var items = getFocusableMenuItems()
    if (items.length > 0) {
      focusMenuItem(items[0])
    }
  }

  function buildSidebarEntry() {
    if (entryWrap) return entryWrap

    entryWrap = makeEl('div', 'dsh-aw-entry')
    entryWrap.setAttribute(ENTRY_ATTR, '1')

    triggerBtn = makeEl('button', 'dsh-aw-trigger')
    triggerBtn.type = 'button'
    triggerBtn.setAttribute('aria-haspopup', 'true')
    triggerBtn.setAttribute('aria-expanded', 'false')
    triggerBtn.setAttribute('aria-label', '下班助手')

    glyphSpan = makeEl('span', 'dsh-aw-glyph')
    glyphSpan.setAttribute('aria-hidden', 'true')
    glyphSpan.appendChild(createSvg('power', 16))

    titleSpan = makeEl('span', 'dsh-aw-title', '下班助手')

    statusDot = makeEl('span', 'dsh-aw-dot')

    triggerBtn.appendChild(glyphSpan)
    triggerBtn.appendChild(titleSpan)
    triggerBtn.appendChild(statusDot)

    triggerBtn.addEventListener('click', function (ev) {
      ev.stopPropagation()
      setMenuOpen(!menuOpen, { restoreFocus: false, focusMenu: !menuOpen })
    })
    triggerBtn.addEventListener('keydown', function (ev) {
      if (ev.key === 'ArrowDown' || ev.key === 'Enter' || ev.key === ' ') {
        if (!menuOpen) {
          ev.preventDefault()
          setMenuOpen(true, { focusMenu: true })
        }
      }
    })

    entryWrap.appendChild(triggerBtn)
    return entryWrap
  }

  function onDocumentPointerDown(ev) {
    if (!menuOpen) return
    if (menuEl && menuEl.contains(ev.target)) return
    if (entryWrap && entryWrap.contains(ev.target)) return
    setMenuOpen(false, { restoreFocus: false })
  }

  function onDocumentKeyDown(ev) {
    if (ev.key === 'Escape' && menuOpen) {
      ev.preventDefault()
      setMenuOpen(false, { restoreFocus: true })
    }
  }

  function onWindowResize() {
    syncEntryGeometry()
    if (menuOpen) positionMenu()
  }

  function onWindowScroll() {
    if (menuOpen) positionMenu()
  }

  function buildMenuAndToasts() {
    if (menuEl) return

    menuEl = makeEl('div', 'dsh-aw-menu')
    menuEl.setAttribute('role', 'menu')
    menuEl.setAttribute('aria-label', '任务完成后电源操作')

    menuEl.appendChild(makeEl('div', 'dsh-aw-menu-hdr', '全部任务完成后'))

    for (var i = 0; i < MODES.length; i++) {
      (function (m) {
        var btn = makeEl('button', 'dsh-aw-item')
        btn.type = 'button'
        btn.setAttribute('role', 'menuitemradio')
        btn.setAttribute('aria-checked', 'false')
        btn.setAttribute('data-mode', m.id)

        var icon = makeEl('span', 'dsh-aw-item-icon')
        icon.appendChild(createSvg(m.icon, 15))

        var body = makeEl('span', 'dsh-aw-item-body')
        body.appendChild(makeEl('span', 'dsh-aw-item-label', m.label))
        body.appendChild(makeEl('span', 'dsh-aw-item-desc', m.desc))

        var check = makeEl('span', 'dsh-aw-item-check')
        check.appendChild(createSvg('check', 14))

        btn.appendChild(icon)
        btn.appendChild(body)
        btn.appendChild(check)

        btn.addEventListener('click', function () {
          var endpoint = m.id === 'off' ? '/disarm' : '/arm'
          var payload = m.id === 'off' ? undefined : { mode: m.id }
          postJson(endpoint, payload).then(function (res) {
            if (isStaleControlResponse(res)) return
            if (res.data && typeof res.data === 'object') applyState(res.data, res.reqSeq)
            if (!res.ok) {
              var detail = (res.data && res.data.error) || res.networkError || ('HTTP ' + res.status)
              cancelFailureText = '操作失败：' + detail
              renderState()
              return
            }
            cancelFailureText = ''
            setMenuOpen(false, { restoreFocus: true })
          })
        })

        menuEl.appendChild(btn)
      })(MODES[i])
    }

    menuEl.appendChild(makeEl('div', 'dsh-aw-sep'))

    var successToggle = makeEl('button', 'dsh-aw-toggle')
    successToggle.type = 'button'
    successToggle.setAttribute('role', 'menuitemcheckbox')
    successToggle.setAttribute('aria-checked', 'false')
    successToggle.setAttribute('data-dsh-aw-only-success', '1')
    var toggleBody = makeEl('span', 'dsh-aw-item-body')
    toggleBody.appendChild(makeEl('span', 'dsh-aw-item-label', '仅全部成功时执行'))
    toggleBody.appendChild(makeEl('span', 'dsh-aw-item-desc', '有会话出错时自动跳过'))
    var sw = makeEl('span', 'dsh-aw-switch')
    successToggle.appendChild(toggleBody)
    successToggle.appendChild(sw)
    successToggle.addEventListener('click', function () {
      var next = !currentState.onlyOnSuccess
      postJson('/config', { onlyOnSuccess: next }).then(function (res) {
        if (isStaleControlResponse(res)) return
        if (res.data && typeof res.data === 'object') applyState(res.data, res.reqSeq)
        if (!res.ok) {
          var detail = (res.data && res.data.error) || res.networkError || ('HTTP ' + res.status)
          showToast('更新设置失败', detail, 'danger')
        }
      })
    })
    menuEl.appendChild(successToggle)

    menuCountdownEl = makeEl('div', 'dsh-aw-menu-cd')
    var cdText = makeEl('span', 'dsh-aw-menu-cd-text', '')
    var cdCancel = makeEl('button', 'dsh-aw-cancel-btn', '立即取消')
    cdCancel.type = 'button'
    cdCancel.addEventListener('click', handleCancelClick)
    menuCountdownEl.appendChild(cdText)
    menuCountdownEl.appendChild(cdCancel)
    menuEl.appendChild(menuCountdownEl)

    menuErrEl = makeEl('div', 'dsh-aw-menu-err', '')
    menuEl.appendChild(menuErrEl)

    menuFooterEl = makeEl('div', 'dsh-aw-menu-foot', '')
    menuEl.appendChild(menuFooterEl)

    menuEl.addEventListener('keydown', function (ev) {
      var items = getFocusableMenuItems()
      if (items.length === 0) return
      var idx = items.indexOf(document.activeElement)
      if (ev.key === 'ArrowDown') {
        ev.preventDefault()
        focusMenuItem(items[(idx + 1 + items.length) % items.length])
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault()
        focusMenuItem(items[(idx <= 0 ? items.length - 1 : idx - 1)])
      } else if (ev.key === 'Home') {
        ev.preventDefault()
        focusMenuItem(items[0])
      } else if (ev.key === 'End') {
        ev.preventDefault()
        focusMenuItem(items[items.length - 1])
      } else if (ev.key === 'Tab') {
        setMenuOpen(false, { restoreFocus: false })
      }
    })

    document.body.appendChild(menuEl)

    // Shared notification stack so secondary notices never obscure the countdown & cancel controls (L1).
    toastStackEl = makeEl('div', 'dsh-aw-toast-stack')

    // Countdown banner (always prioritized first inside the stack; role="region" avoids per-second alert spam)
    bannerEl = makeEl('div', 'dsh-aw-toast danger')
    bannerEl.setAttribute('role', 'region')
    bannerEl.setAttribute('aria-label', '自动电源操作倒计时')
    bannerEl.appendChild(makeEl('div', 't', '任务已完成'))
    bannerEl.appendChild(makeEl('div', 'b', ''))
    bannerErrEl = makeEl('div', 'dsh-aw-toast-err', '')
    bannerEl.appendChild(bannerErrEl)
    var actions = makeEl('div', 'dsh-aw-toast-actions')
    var cancelBtn = makeEl('button', 'dsh-aw-cancel-btn', '取消执行')
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', handleCancelClick)
    actions.appendChild(cancelBtn)
    bannerEl.appendChild(actions)
    toastStackEl.appendChild(bannerEl)

    // Skip / error notice toast (stacked below the countdown banner)
    noteEl = makeEl('div', 'dsh-aw-toast warn')
    noteEl.setAttribute('role', 'status')
    noteEl.appendChild(makeEl('div', 't', '已跳过自动操作'))
    noteEl.appendChild(makeEl('div', 'b', ''))
    toastStackEl.appendChild(noteEl)

    document.body.appendChild(toastStackEl)

    // Dedicated assertive live region for controlled state-change announcements (L2)
    srAlertEl = makeEl('div', 'dsh-aw-sr-only', '')
    srAlertEl.setAttribute('role', 'alert')
    srAlertEl.setAttribute('aria-live', 'assertive')
    srAlertEl.setAttribute('aria-atomic', 'true')
    document.body.appendChild(srAlertEl)

    document.addEventListener('pointerdown', onDocumentPointerDown)
    document.addEventListener('keydown', onDocumentKeyDown)
    window.addEventListener('resize', onWindowResize)
    window.addEventListener('scroll', onWindowScroll, true)
  }

  function positionMenu() {
    if (!menuEl || !triggerBtn || !menuOpen) return
    var rect = triggerBtn.getBoundingClientRect()
    var vw = window.innerWidth
    var vh = window.innerHeight
    var maxH = Math.max(0, vh - 24)
    menuEl.style.maxHeight = Math.round(maxH) + 'px'
    var mw = Math.min(menuEl.offsetWidth || 288, Math.max(0, vw - 24))
    var mh = Math.min(menuEl.offsetHeight || 360, maxH)
    var left, top

    if (isCollapsed) {
      left = Math.max(12, Math.min(rect.right + 4, vw - mw - 12))
      top = Math.min(Math.max(12, rect.top), Math.max(12, vh - mh - 12))
    } else {
      left = Math.max(12, Math.min(rect.left, vw - mw - 12))
      var below = rect.bottom + 4
      if (below + mh <= vh - 12) {
        top = below
      } else {
        top = Math.max(12, Math.min(rect.top - mh - 4, vh - mh - 12))
      }
    }

    menuEl.style.left = Math.round(left) + 'px'
    menuEl.style.top = Math.round(top) + 'px'
  }

  function setMenuOpen(open, opts) {
    menuOpen = !!open
    if (!menuEl || !triggerBtn) return
    triggerBtn.setAttribute('aria-expanded', menuOpen ? 'true' : 'false')
    if (menuOpen) {
      menuEl.classList.add('open')
      positionMenu()
      if (!opts || opts.focusMenu !== false) focusInitialMenuItem()
    } else {
      menuEl.classList.remove('open')
      if (opts && opts.restoreFocus && triggerBtn && typeof triggerBtn.focus === 'function') {
        triggerBtn.focus()
      }
    }
  }

  /**
   * Score how confidently a <nav> is DSH's left sidebar panel-list <nav>
   * (above Workspaces) rather than an unrelated header/dialog/content nav.
   * Returns 0 if rejected, higher score = stronger match.
   */
  function sidebarNavConfidence(nav) {
    if (!nav) return 0
    if (entryWrap && entryWrap.contains(nav)) return 0
    if (nav.closest && nav.closest('header, main, [role="dialog"], [data-slot*="right"]')) return 0

    var parent = nav.parentElement
    var hasWorkspacesSibling = Boolean(
      parent && typeof parent.querySelector === 'function' &&
      parent.querySelector('[data-slot="sidebar.workspaces"]')
    )
    var inScrollport = Boolean(nav.closest && nav.closest('[data-sidebar-scrollport]'))
    if (hasWorkspacesSibling && inScrollport) return 4
    if (hasWorkspacesSibling) return 3
    if (inScrollport) return 2
    if (nav.closest && nav.closest('[data-slot="sidebar"], aside, [class*="sidebar"], [class*="Sidebar"]')) return 1
    return 0
  }

  /**
   * Find the left sidebar panel-list <nav> and the "More / 更多" anchor child directly inside it.
   * Strictly restricts candidates to verified sidebar <nav> elements before matching More.
   */
  function findSidebarInsertionPoint() {
    var navs = document.querySelectorAll('nav')
    var best = null
    var bestScore = 0

    for (var i = 0; i < navs.length; i++) {
      var nav = navs[i]
      var baseScore = sidebarNavConfidence(nav)
      if (baseScore === 0) continue

      var moreBtn = nav.querySelector('button[aria-haspopup="menu"]:not(.dsh-aw-trigger)')
      if (moreBtn) {
        var anchor = moreBtn
        while (anchor && anchor.parentElement !== nav) anchor = anchor.parentElement
        if (anchor && anchor.parentElement === nav) {
          var score = baseScore * 10 + 5
          if (score > bestScore) {
            bestScore = score
            best = { nav: nav, beforeNode: anchor, refBtn: moreBtn }
          }
          continue
        }
      }

      var siblingBtn = nav.querySelector('button:not(.dsh-aw-trigger)')
      if (siblingBtn) {
        var fallbackScore = baseScore * 10
        if (fallbackScore > bestScore) {
          bestScore = fallbackScore
          best = { nav: nav, beforeNode: null, refBtn: siblingBtn }
        }
      }
    }

    return best
  }

  function clearFallbackTriggerGeometry() {
    if (!triggerBtn) return
    triggerBtn.style.height = ''
    triggerBtn.style.paddingLeft = ''
    triggerBtn.style.paddingRight = ''
    triggerBtn.style.gap = ''
    triggerBtn.style.borderRadius = ''
    triggerBtn.style.fontSize = ''
    triggerBtn.style.fontWeight = ''
    triggerBtn.style.lineHeight = ''
  }

  function observeRefButton(sampleBtn) {
    if (sampleBtn === observedRefBtn) return
    if (refBtnObserver) {
      try { refBtnObserver.disconnect() } catch (e) { /* ignore */ }
      refBtnObserver = null
    }
    observedRefBtn = sampleBtn || null
    if (!observedRefBtn || typeof MutationObserver !== 'function') return
    try {
      refBtnObserver = new MutationObserver(function () {
        if (tornDown) return
        syncEntryGeometry(observedRefBtn)
      })
      refBtnObserver.observe(observedRefBtn, { attributes: true, attributeFilter: ['class'] })
    } catch (e) { /* ignore */ }
  }

  function syncNativeButtonClasses(sampleBtn) {
    if (!triggerBtn) return false
    var next = []
    if (sampleBtn && typeof sampleBtn.className === 'string') {
      var parts = sampleBtn.className.split(/\s+/)
      for (var i = 0; i < parts.length; i++) {
        var cls = parts[i]
        if (shouldMirrorNativeClass(cls) && next.indexOf(cls) === -1) {
          next.push(cls)
        }
      }
    }
    for (var j = 0; j < mirroredBtnClasses.length; j++) {
      if (next.indexOf(mirroredBtnClasses[j]) === -1) {
        triggerBtn.classList.remove(mirroredBtnClasses[j])
      }
    }
    for (var k = 0; k < next.length; k++) {
      triggerBtn.classList.add(next[k])
    }
    mirroredBtnClasses = next
    return next.length > 0
  }

  function syncEntryGeometry(refBtn) {
    if (!entryWrap || !triggerBtn) return
    var nav = entryWrap.parentElement
    if (!nav) return

    var sampleBtn = refBtn || nav.querySelector('button[aria-haspopup="menu"]:not(.dsh-aw-trigger)') || nav.querySelector('button:not(.dsh-aw-trigger)')
    observeRefButton(sampleBtn)
    var navWidth = nav.getBoundingClientRect ? nav.getBoundingClientRect().width : 0
    var collapsed = navWidth > 0 && navWidth < 100

    if (!collapsed && sampleBtn) {
      var sampleText = (sampleBtn.textContent || '').trim()
      var sampleWidth = sampleBtn.getBoundingClientRect ? sampleBtn.getBoundingClientRect().width : 0
      if (sampleText.length === 0 && sampleWidth > 0 && sampleWidth <= 48) {
        collapsed = true
      }
    }

    isCollapsed = collapsed
    entryWrap.classList.toggle('dsh-aw-collapsed', collapsed)

    // Mirror DSH's native sidebar row class (e.g. `.wtg9ga_panelRow`) so native
    // geometry and theme plugins like dsh-codex-theme apply live without stale inline styles.
    if (syncNativeButtonClasses(sampleBtn)) {
      clearFallbackTriggerGeometry()
    } else if (sampleBtn && typeof window.getComputedStyle === 'function' && !collapsed) {
      var cs = window.getComputedStyle(sampleBtn)
      if (cs) {
        triggerBtn.style.height = cs.height || ''
        triggerBtn.style.paddingLeft = cs.paddingLeft || ''
        triggerBtn.style.paddingRight = cs.paddingRight || ''
        triggerBtn.style.gap = cs.gap || ''
        triggerBtn.style.borderRadius = cs.borderRadius || ''
        triggerBtn.style.fontSize = cs.fontSize || ''
        triggerBtn.style.fontWeight = cs.fontWeight || ''
        triggerBtn.style.lineHeight = cs.lineHeight || ''
      }
    } else {
      clearFallbackTriggerGeometry()
    }

    var iconSize = collapsed ? 18 : 16
    var currentSvg = glyphSpan && glyphSpan.firstChild
    if (!currentSvg || currentSvg.getAttribute('width') !== String(iconSize)) {
      renderTriggerIcon(iconSize)
    }
  }

  function renderTriggerIcon(size) {
    if (!glyphSpan) return
    var activeMode = (currentState.state === 'countdown' || currentState.state === 'fired') && currentState.countdownMode
      ? currentState.countdownMode
      : currentState.mode
    var info = MODE_MAP[activeMode]
    var iconKind = (info && activeMode !== 'off') ? info.icon : 'power'
    glyphSpan.textContent = ''
    glyphSpan.appendChild(createSvg(iconKind, size || (isCollapsed ? 18 : 16)))
  }

  function attachToSidebar() {
    attachTimer = null
    if (tornDown) return
    var target = findSidebarInsertionPoint()
    if (!target || !target.nav) return

    buildSidebarEntry()
    var nav = target.nav
    var beforeNode = target.beforeNode

    if (beforeNode) {
      if (entryWrap.parentElement !== nav || entryWrap.nextElementSibling !== beforeNode) {
        nav.insertBefore(entryWrap, beforeNode)
      }
    } else if (entryWrap.parentElement !== nav) {
      nav.appendChild(entryWrap)
    }

    if (typeof ResizeObserver === 'function' && observedNav !== nav) {
      if (navResizeObserver) navResizeObserver.disconnect()
      navResizeObserver = new ResizeObserver(function () {
        if (tornDown) return
        syncEntryGeometry()
        if (menuOpen) positionMenu()
      })
      navResizeObserver.observe(nav)
      observedNav = nav
    }

    syncEntryGeometry(target.refBtn)
    renderState()
  }

  function scheduleAttach() {
    if (tornDown || attachTimer !== null) return
    attachTimer = window.setTimeout(attachToSidebar, 50)
  }

  function showToast(title, reason, tone) {
    if (!noteEl) return
    noteEl.className = 'dsh-aw-toast ' + (tone || 'warn') + ' show'
    noteEl.querySelector('.t').textContent = title
    noteEl.querySelector('.b').textContent = reason
    window.clearTimeout(noteTimer)
    noteTimer = window.setTimeout(function () {
      if (noteEl) noteEl.classList.remove('show')
    }, 7000)
  }

  function announceAlert(key, text) {
    if (!srAlertEl || !text || key === lastAnnouncedKey) return
    lastAnnouncedKey = key
    srAlertEl.textContent = text
  }

  function renderState() {
    if (tornDown) return
    var s = currentState
    var activeMode = (s.state === 'countdown' || s.state === 'fired') && s.countdownMode ? s.countdownMode : s.mode
    var modeInfo = MODE_MAP[activeMode] || MODE_MAP.off
    var schedulingPending = s.state === 'countdown' && s.osScheduleState === 'pending' && !(s.deadline > 0)
    var remain = (s.state === 'countdown' && s.deadline > 0)
      ? Math.max(0, Math.ceil((s.deadline - Date.now()) / 1000))
      : 0
    if (s.lastError && s.lastError.at && s.lastError.at !== lastErrorShownAt && (Date.now() - s.lastError.at) < 15000) {
      lastErrorShownAt = s.lastError.at
      if (s.lastError.op === 'cancel') {
        cancelFailureText = s.lastError.message
      } else if (s.lastError.op === 'schedule' && s.osScheduleState === 'uncertain') {
        cancelFailureText = s.lastError.message
      } else {
        showToast('电源操作执行失败', s.lastError.message, 'danger')
      }
    }

    var hasPendingOsRisk = hasPendingOsSchedule(s)
    var hasLocalRisk = s.state === 'countdown' && !hasPendingOsRisk
    var pollErrText = ''
    if (pollFailureCount >= 2) {
      if (hasPendingOsRisk) {
        pollErrText = '与宿主连接中断，系统可能仍计划执行电源操作；请重试取消或在终端执行 shutdown /a'
      } else if (hasLocalRisk) {
        pollErrText = '与宿主连接中断，无法确认本地倒计时是否已取消；请检查 DSH 状态或重试取消'
      }
    }
    var activeErrorText = cancelFailureText || pollErrText

    if (triggerBtn && titleSpan && statusDot) {
      triggerBtn.classList.toggle('dsh-aw-armed', s.mode !== 'off' && s.state === 'idle')
      triggerBtn.classList.toggle('dsh-aw-countdown', s.state === 'countdown' || s.state === 'fired')

      if (s.state === 'countdown') {
        var cdShort = schedulingPending
          ? '正在计划' + modeInfo.shortLabel + '…'
          : (remain > 0 ? remain + 's 后' + modeInfo.shortLabel : '正在' + modeInfo.shortLabel + '…')
        var cdDesc = schedulingPending
          ? '正在计划' + modeInfo.shortLabel
          : (remain > 0 ? remain + ' 秒后' + modeInfo.shortLabel : '正在执行' + modeInfo.shortLabel)
        titleSpan.textContent = cdShort
        triggerBtn.title = '任务已完成，' + cdDesc
        triggerBtn.setAttribute('aria-label', '下班助手，倒计时：' + cdDesc)
        statusDot.className = 'dsh-aw-dot countdown'
      } else if (s.state === 'fired') {
        titleSpan.textContent = '正在' + modeInfo.shortLabel + '…'
        triggerBtn.title = '正在执行' + modeInfo.shortLabel
        triggerBtn.setAttribute('aria-label', '下班助手，正在执行' + modeInfo.shortLabel)
        statusDot.className = 'dsh-aw-dot countdown'
      } else if (s.mode !== 'off') {
        titleSpan.textContent = modeInfo.label
        triggerBtn.title = modeInfo.label + '（已开启，点击切换或关闭）'
        triggerBtn.setAttribute('aria-label', '下班助手，已开启：' + modeInfo.label)
        statusDot.className = 'dsh-aw-dot on'
      } else {
        titleSpan.textContent = '下班助手'
        triggerBtn.title = '下班助手：任务完成后自动电源操作（未开启）'
        triggerBtn.setAttribute('aria-label', '下班助手，当前未开启')
        statusDot.className = 'dsh-aw-dot'
      }
      renderTriggerIcon(isCollapsed ? 18 : 16)
    }

    if (menuEl) {
      var items = menuEl.querySelectorAll('.dsh-aw-item[data-mode]')
      for (var i = 0; i < items.length; i++) {
        var itemMode = items[i].getAttribute('data-mode')
        var selected = itemMode === s.mode
        items[i].classList.toggle('active', selected)
        items[i].setAttribute('aria-checked', selected ? 'true' : 'false')
      }

      var toggle = menuEl.querySelector('[data-dsh-aw-only-success]')
      if (toggle) toggle.setAttribute('aria-checked', s.onlyOnSuccess ? 'true' : 'false')

      var layoutChanged = false
      if (menuCountdownEl) {
        var wasCd = menuCountdownEl.classList.contains('show')
        var showCd = s.state === 'countdown' || (s.state === 'fired' && (s.osScheduleState === 'scheduled' || s.osScheduleState === 'uncertain'))
        menuCountdownEl.classList.toggle('show', showCd)
        if (showCd) {
          menuCountdownEl.querySelector('.dsh-aw-menu-cd-text').textContent = schedulingPending
            ? '正在计划' + modeInfo.shortLabel + '…'
            : (remain > 0 ? remain + ' 秒后' + modeInfo.shortLabel : '即将' + modeInfo.shortLabel)
        }
        if (wasCd !== showCd) layoutChanged = true
      }

      if (menuErrEl) {
        var wasErr = menuErrEl.classList.contains('show')
        menuErrEl.textContent = activeErrorText
        menuErrEl.classList.toggle('show', Boolean(activeErrorText))
        if (wasErr !== Boolean(activeErrorText)) layoutChanged = true
      }

      if (layoutChanged && menuOpen) positionMenu()

      if (menuFooterEl) {
        var statusText = s.mode === 'off'
          ? '当前未开启'
          : '已武装：' + modeInfo.label + '（倒计时 ' + s.countdownSec + 's）'
        var activeDesc = s.agentsAvailable === false ? '未知' : String(s.activeCount || 0)
        var lingerDesc = s.pendingAbortHandleCount > 0 ? (' · 残留取消进程 ' + s.pendingAbortHandleCount) : ''
        menuFooterEl.textContent = statusText + ' · 活跃会话 ' + activeDesc + lingerDesc
      }
    }

    if (bannerEl) {
      var bannerCancelBtn = bannerEl.querySelector('.dsh-aw-cancel-btn')
      if (s.state === 'countdown') {
        bannerEl.querySelector('.t').textContent = '任务已完成'
        bannerEl.querySelector('.b').textContent = schedulingPending
          ? '正在计划自动' + modeInfo.shortLabel + '…'
          : (remain > 0 ? remain + ' 秒后自动' + modeInfo.shortLabel : '正在执行' + modeInfo.shortLabel + '…')
        bannerCancelBtn.style.display = 'inline-block'
        bannerCancelBtn.textContent = cancelFailureText ? '重试取消' : ('取消' + modeInfo.shortLabel)
        bannerEl.classList.add('show')
      } else if (s.state === 'fired') {
        bannerEl.querySelector('.t').textContent = '正在执行' + modeInfo.shortLabel
        bannerEl.querySelector('.b').textContent =
          (activeMode === 'shutdown' || activeMode === 'restart')
            ? ((cancelFailureText || s.osScheduleState === 'uncertain') ? '取消指令失败或状态待确认，系统可能仍计划执行' + modeInfo.shortLabel : '系统指令已生效，无法取消')
            : '正在向系统发送' + modeInfo.shortLabel + '指令…'
        bannerCancelBtn.style.display = ((s.osScheduleState === 'scheduled' || s.osScheduleState === 'uncertain') && (cancelFailureText || s.osScheduleState === 'uncertain')) ? 'inline-block' : 'none'
        bannerCancelBtn.textContent = '重试取消'
        bannerEl.classList.add('show')
      } else {
        bannerEl.classList.remove('show')
      }

      if (bannerErrEl) {
        bannerErrEl.textContent = activeErrorText
        bannerErrEl.classList.toggle('show', Boolean(activeErrorText))
      }
    }

    // Controlled screen-reader announcements: only on state transitions, key milestones, or new errors (L2).
    if (s.state === 'countdown') {
      if (lastAnnouncedCountdownState !== 'countdown') {
        announcedMilestones = {}
        announceAlert(
          'cd-start:' + activeMode + ':' + (s.deadline || 0),
          schedulingPending
            ? '任务已完成，正在计划自动' + modeInfo.shortLabel
            : '任务已完成，' + remain + ' 秒后自动' + modeInfo.shortLabel + '，可随时取消'
        )
      } else if (!schedulingPending) {
        var milestones = [30, 10, 5]
        for (var mIdx = 0; mIdx < milestones.length; mIdx++) {
          var msVal = milestones[mIdx]
          if (remain === msVal && !announcedMilestones[msVal]) {
            announcedMilestones[msVal] = true
            announceAlert('cd-mile:' + activeMode + ':' + (s.deadline || 0) + ':' + msVal, '距离自动' + modeInfo.shortLabel + '还剩 ' + msVal + ' 秒')
            break
          }
        }
      }
    } else if (s.state === 'fired') {
      if (lastAnnouncedCountdownState !== 'fired') {
        announcedMilestones = {}
        announceAlert('fired:' + activeMode, '正在执行自动' + modeInfo.shortLabel)
      }
    } else {
      announcedMilestones = {}
    }
    lastAnnouncedCountdownState = s.state

    if (activeErrorText && activeErrorText !== lastAnnouncedError) {
      lastAnnouncedError = activeErrorText
      announceAlert('err:' + activeErrorText, activeErrorText)
    } else if (!activeErrorText) {
      lastAnnouncedError = ''
    }

    if (s.lastSkip && s.lastSkip.at && s.lastSkip.at !== lastSkipShownAt && (Date.now() - s.lastSkip.at) < 8000) {
      lastSkipShownAt = s.lastSkip.at
      showToast('已跳过自动操作', s.lastSkip.reason, 'warn')
    }
  }

  function applyState(next, seq) {
    if (!next || typeof next !== 'object') return
    if (typeof seq === 'number') {
      if (seq < lastAppliedSeq) return
      lastAppliedSeq = seq
    }
    if (next.state === 'idle' && next.osScheduleState !== 'scheduled' && next.osScheduleState !== 'uncertain') {
      cancelFailureText = ''
    }
    currentState = Object.assign({}, currentState, next)
    renderState()
  }

  function tick() {
    if (tornDown) return
    // Keep countdown display advancing locally even while a network request is pending or hung (M3).
    if (currentState.state === 'countdown') {
      renderState()
    }
    // Avoid overlapping polls or racing against in-flight control mutations (M2 + M3).
    if (pollInFlight || inflightControlCount > 0) return

    pollInFlight = true
    var mySeq = ++stateSeq
    activePollSeq = mySeq
    var myController = null
    var pollReleased = false
    function releasePoll() {
      if (pollReleased) return
      pollReleased = true
      if (pollController === myController) pollController = null
      if (activePollSeq === mySeq) pollInFlight = false
    }

    fetchJsonWithTimeout(BASE + '/state', { cache: 'no-store' }, POLL_TIMEOUT_MS, {
      skipErrorBody: true,
      requireValidJson: true,
      onCreated: function (ctrl) {
        myController = ctrl
        pollController = ctrl
      },
    })
      .then(function (res) {
        releasePoll()
        if (tornDown || mySeq !== stateSeq) return
        if (res.status === 404) {
          if (hasPendingOsSchedule(currentState)) {
            pollFailureCount += 1
            renderState()
            return
          }
          consecutive404Count += 1
          if (consecutive404Count >= 3) teardown()
          return
        }
        consecutive404Count = 0
        if (!res.ok) {
          pollFailureCount += 1
          renderState()
          return
        }
        if (!res.data || typeof res.data !== 'object') return
        pollFailureCount = 0
        applyState(res.data, mySeq)
      })
      .catch(function (err) {
        releasePoll()
        if (tornDown || mySeq !== stateSeq || (err && err.aborted)) return
        pollFailureCount += 1
        renderState()
      })
  }

  function teardown() {
    if (tornDown) return
    tornDown = true
    document.removeEventListener('DOMContentLoaded', mount)
    menuOpen = false
    pollInFlight = false
    pollController = null

    var toAbort = activeControllers.slice()
    activeControllers = []
    for (var a = 0; a < toAbort.length; a++) {
      abortControllerSafe(toAbort[a])
    }

    if (pollInterval !== null) { window.clearInterval(pollInterval); pollInterval = null }
    if (attachTimer !== null) { window.clearTimeout(attachTimer); attachTimer = null }
    if (noteTimer !== null) { window.clearTimeout(noteTimer); noteTimer = null }
    if (bodyObserver) { try { bodyObserver.disconnect() } catch (e) { /* ignore */ } bodyObserver = null }
    if (refBtnObserver) { try { refBtnObserver.disconnect() } catch (e) { /* ignore */ } refBtnObserver = null }
    if (navResizeObserver) { try { navResizeObserver.disconnect() } catch (e) { /* ignore */ } navResizeObserver = null }
    observedNav = null
    observedRefBtn = null

    document.removeEventListener('pointerdown', onDocumentPointerDown)
    document.removeEventListener('keydown', onDocumentKeyDown)
    window.removeEventListener('resize', onWindowResize)
    window.removeEventListener('scroll', onWindowScroll, true)

    var owned = [entryWrap, menuEl, toastStackEl, srAlertEl, styleEl]
    for (var i = 0; i < owned.length; i++) {
      if (owned[i] && owned[i].parentNode) {
        owned[i].parentNode.removeChild(owned[i])
      }
    }
    entryWrap = triggerBtn = glyphSpan = titleSpan = statusDot = null
    menuEl = menuFooterEl = menuCountdownEl = menuErrEl = toastStackEl = bannerEl = bannerErrEl = noteEl = srAlertEl = styleEl = null
    mirroredBtnClasses = []
    window.__dshAfterworkLoaded = false
  }

  window.__dshAfterworkTeardown = teardown

  function mount() {
    if (tornDown) return
    injectStyles()
    buildMenuAndToasts()
    attachToSidebar()

    if (typeof MutationObserver === 'function') {
      try {
        bodyObserver = new MutationObserver(function () {
          if (tornDown) return
          if (!entryWrap || !entryWrap.isConnected) {
            scheduleAttach()
            return
          }
          var target = findSidebarInsertionPoint()
          if (target && target.nav) {
            if (target.beforeNode && (entryWrap.parentElement !== target.nav || entryWrap.nextElementSibling !== target.beforeNode)) {
              scheduleAttach()
            } else if (target.refBtn !== observedRefBtn) {
              syncEntryGeometry(target.refBtn)
            }
          }
        })
        bodyObserver.observe(document.body, { childList: true, subtree: true })
      } catch (e) { /* ignore */ }
    }

    tick()
    pollInterval = window.setInterval(tick, 1000)
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true })
  } else {
    mount()
  }
})()
