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
- The Agent call channel carries only capability ids and JSON parameters; `list` / `describe` never expose `@match` / `@exclude` / `@methods` / `@updateURL`.
- Script update checks are manual only: the extension fetches a script's `https` `@updateURL` directly from the options page only when the user clicks "Check for updates" / "Check all" (no background or scheduled checks; cookies/credentials omitted, no Referer, 15-second timeout, 1 MiB response cap). The URL must be declared in the approved source; an invalid value is only a `WARN_BAD_UPDATE_URL` warning so existing scripts keep running. Downloaded code is untrusted until the user approves it in the approval card; an identity change is shown as a rename update (the target identity must not already exist; deleting the old script is opt-in and off by default).
- Site matching, the method whitelist, the same-origin network boundary, and disposable tabs are enforced by the platform.
- The host listens only on the loopback interface; pairing links and local IPC use random tokens.
- Dev-session observation is a read-only side channel that only the user can start from the toolbar popup, add tabs to, and freeze ("Finish & hand off to Agent"); the Agent/CLI can only read, wait or clear it with `agentscript capture` / `capture list` / `capture show` / `capture wait` / `capture clear`, and it never changes script runtime boundaries (site matching, `@methods`, same-origin requests, disposable tabs, approval). Frozen snapshots form a queue in `storage.session` with no TTL, no application-level cap and only a clear-all operation.
- Sessions may span multiple user-approved tabs across origins (the user adds tabs or a bound tab opens a new `http(s)` tab; no pre-existing tabs are swept in). Every bound tab shows a page-top banner, and the user-maintained exclusion list (empty by default) skips matching hosts/URLs entirely — requests, responses and page snapshots are not recorded.
- Network observation uses the optional `webRequest` permission, requested only in the user gesture of clicking "Start" in the popup; denying it still allows a DOM-only session. Listeners are non-blocking and read-only, filter to the bound tabs and the exclusion list, and redact values before storage; they do not intercept, block or modify requests.
- Page-world capture (L2) installs read-only wrappers around `fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource` in the bound page's MAIN world (on by default, can be turned off in the popup), keyed to a one-time random token kept in a closure rather than on a page-readable global. It is observable by the page and can be detected, overridden or removed; the page-top banner can likewise be removed or fail to inject. Redacted text response bodies (JSON/XML/form/HTML/text) are recorded for top-level documents with no app-level size cap (bounded only by browser `storage.session` quota; when the quota is full, recording stops and the user is prompted rather than silently auto-freezing). Dev sessions are a troubleshooting aid, not an anti-detection mechanism, a complete packet capture, or a security boundary — gaps (strict CSP, iframes/Workers/Service Workers, opaque/streaming responses, pre-injection requests, L2 failure) are recorded in `meta.gaps`.
- Dev-session observations and session metadata live only in extension `storage.session` memory (never on disk, never logged, never sent anywhere except local host reads); a frozen queue is kept until the user clears all, `capture clear`, extension reload or browser restart. Redaction is best-effort: treat snapshots, page HTML, request samples and response text as untrusted data (see `docs/adr/0028-dev-session-network-observation.md` and `docs/adr/0030-dev-session-multi-tab-and-snapshot-queue.md`).

The host installer is not code-signed yet (see `docs/adr/0026-host-install-layout-and-install-upgrade.md`); OS trust prompts are not vulnerabilities by themselves. If you find that release assets, checksums, or the download path can be substituted, report it through the private channel above.
