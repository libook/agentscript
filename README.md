# AgentScript

<img src="packages/extension/src/icons/icon-128.png" alt="AgentScript icon" width="72" align="right">

English | [简体中文](README.zh-CN.md)

**Safely turn any website into tools an Agent can call.**

AgentScript lets you turn pages of websites you use into small scripts (`*.agent.js`). Once you approve a script, it is installed into the browser extension; an Agent invokes it through a local CLI by capability id plus JSON parameters — the script reads or operates on the page in a temporary tab, then the tab closes. Code enters the system only through your approval, and the Agent's call channel never carries code.

> **Project status: developer preview.** The host is not distributed through npm. The Firefox extension is published on [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/); the Chrome Web Store listing is under review, and Edge uses the same Chromium build. This repository and its GitHub Releases remain the sources for the host, the Chrome/Edge extension (prebuilt zip), and release checksums. Prebuilt extension artifacts (`agentscript-extension-chrome-X.Y.Z.zip`, `agentscript-extension-firefox-X.Y.Z.xpi`) are attached to each release. See [Distribution and installation](#distribution-and-installation) for the end-user installation flow: a plain-text skill entry, a Windows x64 installer that places the host in the standard OS location, and the browser extension. To build from source today, follow [Quick start (from source)](#quick-start-from-source). `npm install` only installs dependencies for building the extension; the host is a single Rust binary under `crates/host`, built with Cargo or installed with `cargo install --path crates/host`, and needs no Node.js at runtime.

## Distribution and installation

End-user installation does not depend on `PATH` and needs no terminal configuration; see [ADR-0025](docs/adr/0025-host-last-mile-distribution.md) and [ADR-0026](docs/adr/0026-host-install-layout-and-install-upgrade.md).

1. **Install the skill**: preferably through the skill-install feature built into your Agent's UI, pointing at `skills/agentscript`. The Windows installer can also register the skill into the shared user directory `~/.agents/skills/agentscript` (checked by default, never overwriting an existing directory). The skill contains only `SKILL.md` and `sh`/`ps1` resolver scripts — no binaries.
2. **Install the host**: download and run the Windows x64 installer `agentscript-windows-x64-setup.exe` from [GitHub Releases](https://github.com/libook/agentscript/releases/latest). Only Windows x64 ships first; the installer is **not code-signed yet**, so on a SmartScreen warning choose "More info" → "Run anyway". It installs per-user to `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe` (no admin rights needed). Until macOS / Linux installers ship, users with Rust can install a released version from its GitHub tag: `cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript` (the binary lands in `~/.cargo/bin/agentscript`, or `%USERPROFILE%\.cargo\bin\agentscript.exe` on Windows).
3. **Install the browser extension**: Firefox users install the signed extension from [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) (allow user scripts when prompted; updates arrive through AMO). Chrome/Edge: the Chrome Web Store listing is under review; until it is available, download `agentscript-extension-chrome-X.Y.Z.zip` from the latest GitHub Release, unzip it, open `chrome://extensions` → enable Developer mode → "Load unpacked" → select the extracted folder (on Chrome/Edge 138+ also enable "Allow User Scripts"). Each release also attaches `agentscript-extension-firefox-X.Y.Z.xpi`, which is **unsigned** and only suitable for temporary loading via `about:debugging` ("Load Temporary Add-on") or offline/source builds — prefer the AMO listing for normal Firefox use. The extension and host must share the same major/minor version; verify GitHub downloads against `SHA256SUMS`.
4. **Agent invocation**: the skill's resolver looks up the host in this order: `AGENTSCRIPT_BIN` → `agentscript` on `PATH` → platform standard locations (Windows also checks `%ProgramFiles%\AgentScript\agentscript.exe`; macOS `/usr/local/bin`, `/opt/homebrew/bin`; Linux `~/.local/bin`, `/usr/local/bin`, `/usr/bin`; all fall back to Cargo's `~/.cargo/bin/agentscript` or `%USERPROFILE%\.cargo\bin\agentscript.exe`), then forwards arguments unchanged — no `PATH` edits needed. If no host is found it returns `HOST_NOT_INSTALLED` (exit code 2); the skill runs its bundled `scripts/install.ps1` (downloads the official installer, verifies it against `SHA256SUMS`, runs it) **only after explicit user consent**, otherwise it hands the command to the user.

When the host is unreachable, the extension's options page also shows a download entry for the current OS and a three-step setup note; once installed, the extension reconnects automatically without pairing again. The host does not auto-update in the background: upgrades are explicit runs of `agentscript upgrade` (downloads and verifies the installer from GitHub Releases, stops the running host, then starts the silent installer) or a new installer run by hand. `agentscript upgrade --check` only checks the latest release, and `agentscript --version` prints the current host version.

## Security model

- **Code enters only through human approval.** Local file import, direct install from a URL, and config pack import all require you to confirm in an approval card or batch approval list; no "approved" state is stored. Code you write or edit yourself in the editor is authorized on save.
- **The call channel carries only a capability id and JSON parameters.** An Agent cannot execute arbitrary code out of thin air and cannot approve installations for you; it can only invoke capabilities you have installed and enabled.
- **Platform-enforced boundaries**:
  - **Site match / site exclude**: `@match` decides which pages a script may be injected into, and `@exclude` carves out exceptions. Entry rendering, the actual tab URL before injection, and `location.href` after injection are all checked against the same rules.
  - **Method whitelist**: `@methods` controls which HTTP methods a script may use (by default only `GET` and `HEAD`; once declared it is the complete whitelist).
  - **Same-origin network boundary**: requests made by the script itself may only target the current page's origin (matching scheme, host, and effective port). Cross-origin requests or undeclared methods are rejected before being sent (`PERMISSION_DENIED`), and scripts cannot relax this boundary through metadata.
  - **Disposable tab per invocation**: each call opens a fresh tab, runs, and closes; scripts share no state.
- **Auditable approval**: the approval card shows the site scope, exclusions, methods, and full code; when overwriting an existing script it additionally shows a field-by-field metadata comparison and a line-level diff of the script body. `list` / `describe` never expose `@match`/`@exclude`/`@methods` to the Agent. The invocation log is written by the executor and cannot be altered by the Agent.
- **Not a sandbox against deliberately malicious code**: the network boundary covers common request entry points, but you should still read the full code when approving. See [ADR-0021](docs/adr/0021-script-network-boundary-and-method-whitelist.md).

## Components

| Component | Location | Responsibility |
|---|---|---|
| Host | `crates/host` | Local daemon + CLI implemented in Rust (single binary `agentscript`). Any `agentscript` command starts the daemon automatically (bound to `127.0.0.1:19420` only); it stores no scripts and caches no contracts, and needs no Node.js at runtime. |
| Executor | `packages/extension` | Browser extension (Chrome/Edge 135+, Firefox 136+, one codebase). The sole keeper and runner of scripts. |
| Core | `packages/core` | `.agent.js` parsing, `@match`/`@exclude` pattern validation, parameter validation (interpreted, CSP-safe, no `eval`). |

## Quick start (from source)

All commands below run in the **repository root**. Requirements: Rust toolchain (stable) to build the host; Node.js 22+ to build the extension; Chrome/Edge 135+ or Firefox 136+.

```bash
npm install
npm run build -w @agentscript/extension
cargo build --release -p agentscript   # produces target/release/agentscript (agentscript.exe on Windows)
cargo install --path crates/host             # optional: install into PATH (~/.cargo/bin) as `agentscript`
```

1. **Load the extension**
   - Chrome/Edge: `chrome://extensions` → enable Developer mode → "Load unpacked" → select `packages/extension/dist/chrome`. On **138+**, also enable **"Allow User Scripts"** on the extension details page.
   - Firefox: `about:debugging` → "Load Temporary Add-on" → select `packages/extension/dist/firefox/manifest.json`, and allow "User Scripts" in the extension permissions. For normal use you can also install the signed build from [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/).
2. **Pair (once)**: run `agentscript pair`, then open the printed link (valid for 5 minutes) in the browser with the extension and click "Confirm connection".
3. **Install scripts**: open the extension options page and pick `.agent.js` files from `examples/` (multi-select opens the batch approval list), or import `examples/config-pack-demo.json` to load all eight demo scripts at once — approval is still a manual checkbox.
4. **Try it** (built-in demo site, no external website needed):

```bash
npm run demo                                                     # listens on http://127.0.0.1:8787
# in another terminal:
agentscript list                                                # capability list: only id and description
agentscript describe agentscript-examples/get-item              # fetch contract: params, returns, entry
agentscript run list-items                                      # {"ok":true,"result":{"ids":["apple","pear","plum"]}}
agentscript run get-item --params '{"id":"apple"}'               # read a page
agentscript run submit-note --params '{"note":"first note"}'     # write operation
curl http://127.0.0.1:8787/api/notes                             # verify the write reached the site
```

For full installation steps, script format, approval, invocation log, tasks page, and error codes, see the [User guide](docs/user-guide.md) (currently in Chinese).

## Writing a capability

One capability = one `.agent.js` file: metadata block → `@schema` block → script body.

```js
// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description 读取演示站点单个条目的标题与价格
// @version     1.0.0
// @match       http://127.0.0.1/*
// @entry       http://127.0.0.1:8787/items/{{id}}
// @timeout     30
// ==/AgentScript==
/* @schema
{
  "params": {
    "type": "object",
    "properties": { "id": { "type": "string", "description": "Item id from list-items" } },
    "required": ["id"],
    "additionalProperties": false
  },
  "returns": {
    "type": "object",
    "properties": { "id": { "type": "string" }, "title": { "type": "string" } },
    "required": ["id", "title"]
  }
}
*/
({
  assertCompatible() {
    // Runs before every call to confirm the page structure still matches; must explicitly return true
    if (!document.querySelector('h1.title')) throw new Error('No h1.title: possibly redirected or missing item');
    return true;
  },
  async run(params) {
    const title = document.querySelector('h1.title');
    return { id: params.id, title: title.textContent.trim() };
  },
})
```

Metadata tags: `@name` (required), `@namespace` (identity = namespace + name), `@description` (the only signal in `list`), `@version` (display only), `@match` (required, repeatable, optional port), `@exclude` (repeatable; same syntax as `@match`), `@methods` (optional; default `GET, HEAD`), `@entry` (required; URL template with `{{param}}` placeholders), `@timeout` (seconds, default 30), `@visible` (foreground tab when `true`).

- The script body is either a function expression `async (params) => ...` or an object `({ assertCompatible?, run })`.
- The compatibility assertion `assertCompatible` runs before `run`; only a strict `await assertCompatible(params) === true` lets `run` proceed. Otherwise the call ends with `PAGE_INCOMPATIBLE`, the body does not run, the tab closes immediately, and there is no automatic retry.
- Scripts can only reach the current page's origin and are bound by `@methods`; the return value must be JSON-serializable and at most 1 MiB.
- Validate locally before installing: `agentscript validate path/to/script.agent.js` (no host, no install; reports error code and line).

Agent-facing guidance for authoring and calling scripts lives in [`skills/agentscript`](skills/agentscript/SKILL.md).

## CLI at a glance

Every command writes a single-line JSON to stdout: `{"ok":true,"result":...}` or `{"ok":false,"error":{"code","message"}}`; exit codes `0` success / `1` capability error / `2` system error.

| Command | Purpose |
|---|---|
| `agentscript list [keywords...] [--full]` | Capability list (by default only `id` and `description`) |
| `agentscript describe <id...>` | Fetch capability contracts (params, returns, entry, timeout), item by item |
| `agentscript run <id> --params '<json>' [--browser <name>]` | Invoke a capability |
| `agentscript validate <file>` | Validate a `.agent.js` locally without starting the host |
| `agentscript pair` / `unpair <name>` | Create a pairing link / revoke pairing |
| `agentscript status` | Executor connections and queue (does not start the host) |
| `agentscript tasks` / `cancel <id...>` / `cancel --queued` | Inspect/cancel invocations, clear queued items (does not start the host) |
| `agentscript stop` | Stop the host daemon (the next real call starts it again) |

Key error codes: `HOST_NOT_INSTALLED` (the resolver could not find the host), `PERMISSION_DENIED` (request outside the origin boundary or undeclared method), `URL_MISMATCH`, `PAGE_NAVIGATED`, `PAGE_INCOMPATIBLE`, `TIMEOUT`, `SCRIPT_ERROR`, `RESULT_TOO_LARGE`, `INVOCATION_CANCELLED`, `EXECUTOR_OFFLINE`, `EXECUTOR_INCOMPATIBLE`, `CAPABILITY_NOT_FOUND`. See [User guide · Error codes](docs/user-guide.md#错误码) for the full table.

## Documentation

- [User guide](docs/user-guide.md) (Chinese): installation, script format, approval and batch approval, script library, config packs, invocation log, tasks page, error codes, troubleshooting, known limits
- [Glossary](GLOSSARY.md) (Chinese): precise meanings of capability, script, approval, invocation log, site match, host installer, resolver, and more
- [Architecture decision records](docs/adr/): ADR-0001 to ADR-0026 (code/call separation, pairing channel, ephemeral pages, CSP-safe parsing, approval as an event, version compatibility, cancellation, network permissions, the Rust host rewrite, host distribution and install layout, and more)
- [Development conventions](AGENTS.md) and [`docs/agents/`](docs/agents/): testing rules and the release/version-sync checklist ([releasing.md](docs/agents/releasing.md))
- [`skills/agentscript`](skills/agentscript/SKILL.md): skill for Agents (calling flow, resolver scripts and script authoring rules)
- [Contributing](CONTRIBUTING.md), [Security policy](SECURITY.md), [Privacy policy](PRIVACY.md), [Maintainers](MAINTAINERS.md), [Third-party notices](THIRD_PARTY_NOTICES.md) — Chinese versions: [参与贡献](CONTRIBUTING.zh-CN.md), [安全策略](SECURITY.zh-CN.md), [隐私政策](PRIVACY.zh-CN.md), [简体中文 README](README.zh-CN.md)
- [Firefox Add-ons listing](https://addons.mozilla.org/addon/agentscript/) (signed Firefox extension)
- [CHANGELOG](CHANGELOG.md): release history

## Development

```bash
npm test                       # Rust host tests + all JS workspace tests
npm run test:host              # Rust host only: cargo test --workspace
npm test -w @agentscript/extension   # extension only
npm run demo                   # start the local demo site on 127.0.0.1:8787
```

Tests live next to the code: inline unit tests under `crates/host/src/` and integration tests under `crates/host/tests/` for the Rust host, and `packages/*/test/` for the extension and core; installable sample scripts are in `examples/`. Build outputs `packages/extension/dist/` and the Rust `target/` directory are git-ignored; rebuild the extension with `npm run build -w @agentscript/extension` and the host with `cargo build --release -p agentscript`.

## Known limits

- Safari is not supported yet (planned for v2); Edge shares Chromium and has not been verified separately.
- Background tab timers are throttled by browsers to roughly 1 second; set `@visible true` for scripts that are timing-sensitive or rely on page timers.
- Scripts run in an isolated world with DOM access and same-origin requests only; there are no GM_* APIs, no cross-origin requests, and no access to page JS variables.
- Single-page capabilities: a full-page navigation during execution interrupts the script; multi-page flows are chained by the Agent across several capabilities.
- Host and extension require matching major and minor versions (patch may differ); on mismatch the extension keeps its credentials and enters the `incompatible` state — update either side to recover.
