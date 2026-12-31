# dsh-afterwork

[![npm version](https://img.shields.io/npm/v/dsh-afterwork?logo=npm)](https://www.npmjs.com/package/dsh-afterwork)

English | [中文](README.md)

> Wrap up your tasks and clock out automatically — a zero-dependency Windows power-action plugin for DeepSeek Harness `0.4.x` Desktop & Web.

Running long tasks (migrations, code generation, test suites, overnight jobs)? Open the **Afterwork (下班助手)** dropdown directly above **More / 更多** in the left sidebar, pick your post-task power action, and let Windows shut down, restart, sleep, hibernate, lock, or turn off the display once all tasks finish — with a cancellable countdown.

## Features

- **Native sidebar menu entry + dropdown**: sits directly above the **More / 更多** item above Workspaces in the left sidebar (adapts to expanded & collapsed rail modes and light/dark/custom themes).
- **Selectable post-task actions**:
  - **Shutdown** (`shutdown /s /t ...`)
  - **Restart** (`shutdown /r /t ...`)
  - **Sleep** (`SetSuspendState(Suspend)` via PowerShell after a cancellable countdown; resets to off ~5 s after the command exits cleanly)
  - **Hibernate** (`shutdown /h` after a cancellable countdown; resets to off ~5 s after the command exits cleanly)
  - **Lock screen** (`user32.dll` `LockWorkStation()` via PowerShell with return-value check after a cancellable countdown; resets to off ~5 s after the command exits cleanly)
  - **Screen off** (`user32.dll` `SendMessageTimeout(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2, SMTO_ABORTIFHUNG, 5000)` via PowerShell to turn off the display while keeping the PC running; resets to off ~5 s after the command exits cleanly)
  - **Off** (disable)
- **Live "Only on success" toggle** inside the dropdown: skips execution with a notice if any root session errored in the batch (errors stay preserved across mid-batch mode switches).
- **Cancellable countdown & safety guards**:
  - Triggers after an active batch completes and all live agents (including subagents and queued `inbox` turns) return to idle.
  - Starting a new task during the countdown automatically cancels the pending action while keeping the mode armed.
  - Serialized command queue eliminates schedule-vs-cancel races, checks process exit codes, surfaces cancel/polling failures with retry controls, and guards disposal.
- **DSH `0.4.x` Desktop & Web compatible**: injects via `webserver/index-inject` (for Desktop `dsh-app://app` and Web) with `webServer.tapIndex` fallback, and uses `agents.list()` + `subagents.rootOf()` with legacy `agents.roots()` fallback.
- **Built-in updates via npm**: published on npm as [`dsh-afterwork`](https://www.npmjs.com/package/dsh-afterwork) so you can check and update directly from DSH's Plugins view.

## Install

### Option 1: Install from npm (Recommended)

In DSH sidebar **Plugins → Add Plugin**, enter `dsh-afterwork`, or install via CLI:

Desktop profile:

```sh
dsh plugin --profile desktop add dsh-afterwork
```

Web profile:

```sh
dsh plugin --profile web add dsh-afterwork
```

> Inside DSH Desktop's built-in terminal you can also run `dsh plugin add dsh-afterwork` (specify `--profile desktop` or `--profile web` if no default profile is configured).

On DSH versions with client hot loading, the menu appears automatically when enabled.

### Option 2: Install from local source (Development)

```sh
git clone https://github.com/yrt083/dsh-afterwork.git
dsh plugin --profile desktop add ./dsh-afterwork
```

### Update

- **Installed from npm**: open DSH sidebar **Plugins** → select `dsh-afterwork` → check and update in the **Version** section.
- DSH versions with client hot loading replace the menu in open windows without a restart. Updates reset the power action to off, so select the mode again after updating.
- **Previously installed from local path or GitHub**: uninstall the old copy first (`dsh plugin --profile desktop remove dsh-afterwork`, or `dsh plugin --profile web remove dsh-afterwork` for Web), then reinstall `dsh-afterwork` from npm.

### Uninstall

Desktop profile:

```sh
dsh plugin --profile desktop remove dsh-afterwork
```

Web profile:

```sh
dsh plugin --profile web remove dsh-afterwork
```

You can also disable or uninstall the plugin directly in DSH's **Plugins** panel.

## Config

Edit your profile's `cordis.patch.yml`:

```yaml
- id: dsh-afterwork
  config:
    countdownSec: 30      # countdown seconds (10–600, default 30)
    marginSec: 5          # extra slack on OS `shutdown /t` (0–60, default 5)
    onlyOnSuccess: false  # skip when a root session errors in the batch (default false)
    # trustedOrigins:     # optional explicit allowlist for non-loopback reverse-proxy Web UI origins
    #   - https://dsh.example.com
```

## Log

`$DSH_HOME/dsh-afterwork.log`

## Test

```sh
npm test
```

## Known Limitations

- **Windows only**: relies on Windows power commands; stays inert with a log entry on other platforms.
- Armed state is kept in memory: resets to off when DSH restarts.
- On older versions without client hot loading, reload the Web UI or restart DSH Desktop after installing or updating.

## Credits

- Evolved from [virggle/dsh-shutdown-after-task](https://github.com/virggle/dsh-shutdown-after-task) (MIT)
- Event wiring modeled after [yang040709/dsh-win-toast-notify](https://github.com/yang040709/dsh-win-toast-notify) (MIT)
- Plugin structure modeled after [keyiadiannao/dsh-power-button](https://github.com/keyiadiannao/dsh-power-button) (MIT)

## License

[MIT](LICENSE)
