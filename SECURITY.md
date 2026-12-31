# Security Policy

`dsh-afterwork` executes Windows power commands (`shutdown.exe` for shutdown,
restart, abort, and hibernate; and hidden `powershell.exe` invoking
`System.Windows.Forms.Application.SetSuspendState(PowerState.Suspend)` for
sleep, `LockWorkStation()` for lock screen, and `SendMessageTimeout()` with
`SC_MONITORPOWER` to turn off the display) on your own
machine — that is its entire purpose. Review before you trust:

- The plugin is **Windows-only** and stays inert on other platforms.
- The sidebar menu and authenticated HTTP routes are the only ways to arm it;
  it never arms itself on startup.
- All mutating `POST` routes (`/arm`, `/disarm`, `/cancel`, `/config`) enforce
  strict HTTP method checks and reject untrusted `Origin` headers. By default,
  only requests with no `Origin` header, DSH Desktop (`dsh-app://app`), or
  loopback HTTP(S) origins (`localhost`, `127.0.0.1`, `::1`) are allowed. If
  you expose DSH Web UI through a non-loopback reverse proxy, explicitly list
  its public origin in `trustedOrigins` in `cordis.patch.yml`.
  Request body contracts are validated per route: `/config` requires a strict
  JSON patch object with allowlisted fields (`onlyOnSuccess`, `countdownSec`),
  `/arm` accepts `{ "mode": "shutdown" | "restart" | "sleep" | "hibernate" | "lock" | "screenoff" }`
  (plus a legacy zero-byte empty body defaulting to `shutdown`), and `/cancel`
  and `/disarm` do not consume request bodies.
- On DSH `0.4.x`, all HTTP routes inherit `webServer`'s default `auth: "required"`
  policy.
- The injected UI script and routes are served by the same loopback web server
  used by DSH.

## Reporting a Vulnerability

Open an issue in this repository, or contact the maintainers directly.
Because this plugin can turn off the display or power off, restart, sleep, hibernate,
or lock the machine, please describe the exact conditions that trigger the behavior you are
reporting.
