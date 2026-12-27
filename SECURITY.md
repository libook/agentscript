# Security Policy

English | [简体中文](SECURITY.zh-CN.md)

## Supported versions

AgentScript is in developer preview. Security fixes are provided only for the latest **0.7.x** pre-release line. Please upgrade before reproducing an issue on an older version.

## Reporting a vulnerability

Report vulnerabilities through GitHub's private vulnerability reporting. Do not open a public issue or post directly exploitable details in public discussions:

<https://github.com/libook/agentscript/security/advisories/new>

Please include as much of the following as you can:

- Affected component and version (host `agentscript --help` / extension options page), OS and browser versions;
- Reproduction steps or a minimal PoC (a `.agent.js` script, command-line arguments, or extension actions);
- The security boundary you believe was bypassed, and the actual impact.

Maintainers are volunteers; we will acknowledge receipt as soon as possible and follow up in the private advisory. Please keep details confidential until a fix is released.

## Security boundaries at a glance

AgentScript's threat model, trust boundaries, and known limits are documented in `README.md`, `docs/user-guide.md`, and `docs/adr/` (especially ADR-0021). Please confirm the issue falls outside the boundaries explicitly documented there:

- Code enters the system only through human approval; approved code is constrained by the security boundaries, but this is not a sandbox against deliberately malicious code.
- The Agent call channel carries only capability ids and JSON parameters; `list` / `describe` never expose `@match` / `@exclude` / `@methods`.
- Site matching, the method whitelist, the same-origin network boundary, and disposable tabs are enforced by the platform.
- The host listens only on the loopback interface; pairing links and local IPC use random tokens.
- Dev-session observation is a read-only side channel that only the user can start from the toolbar popup and freeze ("Finish & hand off to Agent"); the Agent/CLI can only read, wait or discard it with `agentscript capture` / `capture wait` / `capture clear`, and it never changes script runtime boundaries (site matching, `@methods`, same-origin requests, disposable tabs, approval).
- Network observation uses the optional `webRequest` permission, requested only in the user gesture of clicking "Start" in the popup; denying it still allows a DOM-only session. Listeners are non-blocking and read-only, filter to the bound tab and initial origin, and redact values before storage; they do not intercept, block or modify requests.
- Page-world capture (L2) installs read-only wrappers around `fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource` in the bound page's MAIN world (on by default, can be turned off in the popup). It is observable by the page and can be detected, overridden or removed; the page-top banner can likewise be removed or fail to inject. Dev sessions are a troubleshooting aid, not an anti-detection mechanism, a complete packet capture, or a security boundary — gaps (strict CSP, Workers/Service Workers, cross-origin opaque responses, page-initiated traffic, streams, pre-injection requests) are recorded in `meta.gaps`.
- Dev-session observations and session metadata live only in extension `storage.session` memory (never on disk, never logged, never sent anywhere except local host reads); a frozen hand-off snapshot is kept at most 5 minutes and cleared on expiry, stop/clear, a new session, `capture clear`, extension reload or browser restart. Redaction is best-effort: treat snapshots, page HTML and request samples as untrusted data (see `docs/adr/0028-dev-session-network-observation.md`).

The host installer is not code-signed yet (see `docs/adr/0026-host-install-layout-and-install-upgrade.md`); OS trust prompts are not vulnerabilities by themselves. If you find that release assets, checksums, or the download path can be substituted, report it through the private channel above.
