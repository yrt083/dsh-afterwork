# Changelog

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
