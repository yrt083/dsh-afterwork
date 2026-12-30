# dsh-afterwork

> Wrap up your tasks and clock out automatically — a zero-dependency Windows power-action plugin for DeepSeek Harness `0.4.x` Desktop & Web.

Running long tasks (migrations, code generation, test suites, overnight jobs)? Open the **Afterwork (下班助手)** dropdown directly above **More / 更多** in the left sidebar, pick your post-task power action, and let Windows shut down, restart, hibernate, or lock once all tasks finish — with a cancellable countdown.

[中文](README.md)

## Features

- **Native sidebar menu entry + dropdown**: sits directly above the **More / 更多** item above Workspaces in the left sidebar (adapts to expanded & collapsed rail modes and light/dark/custom themes).
- **Selectable post-task actions**:
  - **Shutdown** (`shutdown /s /t ...`)
  - **Restart** (`shutdown /r /t ...`)
  - **Hibernate** (`shutdown /h` after a cancellable countdown)
  - **Lock screen** (`rundll32 user32.dll,LockWorkStation` after a cancellable countdown)
  - **Off** (disable)
- **Live "Only on success" toggle** inside the dropdown: skips execution with a notice if any root session errored in the batch (errors stay preserved across mid-batch mode switches).
- **Cancellable countdown & safety guards**:
  - Triggers after an active batch completes and all live agents (including subagents and queued `inbox` turns) return to idle.
  - Starting a new task during the countdown automatically cancels the pending action while keeping the mode armed.
  - Serialized command queue eliminates schedule-vs-cancel races, checks process exit codes, surfaces cancel/polling failures with retry controls, and guards disposal.
- **DSH `0.4.x` Desktop & Web compatible**: injects via `webserver/index-inject` (for Desktop `dsh-app://app` and Web) with `webServer.tapIndex` fallback, and uses `agents.list()` + `subagents.rootOf()` with legacy `agents.roots()` fallback.

## Install

Desktop profile:

```sh
dsh plugin --profile desktop add dsh-afterwork
```

Web profile:

```sh
dsh plugin --profile web add dsh-afterwork
```

Local path (development):

```sh
dsh plugin --profile desktop add ./dsh-afterwork
```

Restart DSH to activate.

## Config

Edit your profile's `cordis.patch.yml`:

```yaml
- id: dsh-afterwork
  config:
    countdownSec: 60      # countdown seconds (10–600, default 60)
    marginSec: 5          # extra slack on OS `shutdown /t` (0–60, default 5)
    onlyOnSuccess: true   # skip when a root session errors in the batch
```

## Log

`$DSH_HOME/dsh-afterwork.log`

## Test

```sh
npm test
```

## Uninstall

```sh
dsh plugin --profile desktop remove dsh-afterwork
```

## Credits

- Evolved from [virggle/dsh-shutdown-after-task](https://github.com/virggle/dsh-shutdown-after-task) (MIT)
- Event wiring modeled after [yang040709/dsh-win-toast-notify](https://github.com/yang040709/dsh-win-toast-notify) (MIT)
- Plugin structure modeled after [keyiadiannao/dsh-power-button](https://github.com/keyiadiannao/dsh-power-button) (MIT)

## License

MIT
