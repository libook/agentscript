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

The host installer is not code-signed yet (see `docs/adr/0026-host-install-layout-and-install-upgrade.md`); OS trust prompts are not vulnerabilities by themselves. If you find that release assets, checksums, or the download path can be substituted, report it through the private channel above.
