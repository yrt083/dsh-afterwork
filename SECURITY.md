# Security Policy

`dsh-afterwork` executes Windows power commands (`shutdown.exe` and
`rundll32.exe user32.dll,LockWorkStation`) on your own machine — that is its
entire purpose. Review before you trust:

- The plugin is **Windows-only** and stays inert on other platforms.
- The sidebar menu and authenticated HTTP routes are the only ways to arm it;
  it never arms itself on startup.
- Mutating `POST` routes (`/arm`, `/disarm`, `/cancel`, `/config`) enforce
  strict JSON validation and reject untrusted `Origin` headers (allowing only
  DSH Desktop `dsh-app://app`, loopback HTTP(S), or same-origin requests).
- On DSH `0.4.x`, all HTTP routes inherit `webServer`'s default `auth: "required"`
  policy.
- The injected UI script and routes are served by the same loopback web server
  used by DSH.

## Reporting a Vulnerability

Open an issue in this repository, or contact the maintainers directly.
Because this plugin can power off, restart, hibernate, or lock the machine,
please describe the exact conditions that trigger the behavior you are
reporting.
