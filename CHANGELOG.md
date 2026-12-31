# Changelog

## v0.4.1 (2027-01-01)

- Fixed a client loading error in v0.4.0 that could leave the sidebar menu missing until DSH restarted. The client now registers directly with the DSH module loader.

## v0.4.0 (2027-01-01)

- DSH versions with client hot loading now install and update the sidebar menu in open windows without a restart. Select the power action again after updating.
- The client retries while the host replaces its routes and removes old menus and polling timers on reload. Older DSH versions can still load the menu on page startup.

## v0.3.0 (2026-12-31)

- Added **Screen off** to turn off the display after tasks finish while Windows keeps running. You can cancel during the countdown.
- Moved the countdown popup to the bottom-right corner and reduced the default countdown from 60 to 30 seconds.
- **Only on success** now defaults to off. By default, the selected action runs even if a task failed. Explicit settings for both the toggle and countdown still take precedence.

## v0.2.0 (2026-12-31)

- **Post-task Sleep & reliable Lock screen (Windows)**:
  - Added **Sleep** mode (`SetSuspendState(Suspend)` via hidden PowerShell) with cancellable countdown and local-process watchdog.
  - Replaced `rundll32 user32.dll,LockWorkStation` with Win32 P/Invoke `LockWorkStation()` via hidden PowerShell, verifying its Boolean return value and `GetLastWin32Error()`.
- **Cordis 4.x compatibility fix**:
  - Replaced uninjected `ctx.setTimeout` access (which threw `cannot get property "std:timer" without inject` in DSH 0.4.x and prevented local sleep/hibernate/lock countdowns from firing) with native Node timers and clean disposal teardown.
- **OS power lifecycle & concurrency hardening**:
  - Added active 1s OS countdown readiness monitoring (`inbox.nextTurn`/`nextStep` & enumeration failures), live cancellation when enabling `onlyOnSuccess` on an errored batch, fresh activity baselines when arming from `off`, and bounded completion retries on transient enumeration failures.
  - Added bounded timeouts and termination handling for `shutdown /s`, `/r`, `/a` and local executable lookups, `ERROR_NO_SHUTDOWN_IN_PROGRESS` (1116) reconciliation, snapshotted per-countdown timing derived from actual dispatch time, and host-scoped surviving `/s` & `/a` process tracking across reloads.
  - Reserved request arrival order (`controlSeq`) at `/arm` route entry before body streaming and decoupled it from committed intent (`modeSeq`) so rejected arms cannot invalidate manual disarms and latest-arriving requests win.
  - Added optional `trustedOrigins` allowlist in `cordis.patch.yml` for reverse-proxy Web UI deployments, and updated `SECURITY.md` with exact per-route request contracts.
- **Sidebar UI & accessibility improvements**:
  - Aligned sidebar trigger and dropdown menu styling with native DSH **More / 更多** entries.
  - Added bounded `fetchJsonWithTimeout` (covering response-body reads) with `AbortController` teardown, non-overlapping polls, local countdown tick updates, and sequence guards across all control-response UI effects.
  - Stacked countdown banner and secondary notices in a shared container to prevent occlusion; made trigger `aria-label` dynamic and moved alert announcements to a controlled live region.
- **Tooling & tests**:
  - Converted `scripts/submit-to-awesome.mjs` to ESM with credential-safe `GIT_ASKPASS` push, sanitized errors, isolated temp working directories, fork-readiness polling, `process.execPath` npm CLI execution, and CI verification.
  - Expanded zero-dependency smoke test suite under a strict Cordis 4.x `ctx` proxy covering all state-machine, concurrency, UI, and script regressions.

## v0.1.0 (2026-12-31)

Initial release of `dsh-afterwork`（下班助手）, evolved from `virggle/dsh-shutdown-after-task`.

- **Post-task power suite (Windows)**:
  - Supports **Shutdown**, **Restart**, **Hibernate**, **Lock screen**, and **Off** with a configurable cancellable countdown.
  - Includes a live **Only on success** toggle that skips execution if any root session errored in the batch (preserving batch errors across mode switches).
- **Native sidebar UI**:
  - Placed directly above **More / 更多** in the left sidebar panel list (above Workspaces), adapting to expanded/collapsed rail states and DSH theme tokens.
  - Dropdown menu with action selection, success-only toggle, keyboard navigation, and live countdown cancel controls with error feedback.
- **DSH 0.4.x Desktop & Web compatibility**:
  - Injects the UI script via `webserver/index-inject` (`script-src` row) so DSH Desktop (`dsh-app://app`) loads the plugin UI reliably, while keeping `webServer.tapIndex` as a fallback for older Web builds.
  - Detects active sessions via `agents.list()` + `subagents.rootOf()` (checking both running agents and queued `inbox` turns, with fallback to `agents.roots()`).
  - Enforces strict HTTP method, JSON body, and `Origin` validation (allowing `dsh-app://app`, loopback, and same-origin requests).
- **Reliability & safety guards**:
  - Serialized power command queue with coalesced cancellation and generation guards eliminates schedule-vs-cancel races, rejects cancellation with HTTP 409 once hibernate/lock has dispatched, blocks triggers on agent enumeration errors or stray idle events, and preserves recovery controls if disposal abort fails.
