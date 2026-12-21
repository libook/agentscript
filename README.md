# AgentScript

<img src="packages/extension/src/icons/icon-128.png" alt="AgentScript icon" width="72" align="right">

English | [简体中文](README.zh-CN.md)

**Turn any website into a tool your AI agent can call — safely.**

AgentScript turns pages you use into small scripts (`*.agent.js`) that your AI agent can call as tools. You review and approve each script in the browser extension; your agent then invokes it through the local `agentscript` CLI using only a capability id and JSON parameters. Each call runs in a temporary tab, stays within the sites and HTTP methods you approved, returns the result to your machine, and closes the tab. Code enters the system only through your approval — the agent's call channel never carries code.

> **Just came from the browser extension store?** The extension needs the local **AgentScript CLI (host)** on the same computer to work. Follow the four steps below: install the extension → install the CLI → pair once → add scripts.

## Get started (users)

### 1. Install the browser extension

- **Firefox (136+)**: install the signed extension from [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/); updates arrive through AMO. Allow user scripts if prompted.
- **Chrome / Edge (135+)**: the Chrome Web Store listing is under review. Until it is live, download `agentscript-extension-chrome-X.Y.Z.zip` from [GitHub Releases](https://github.com/libook/agentscript/releases/latest), unzip it, open `chrome://extensions` → enable Developer mode → "Load unpacked" → select the extracted folder. On Chrome/Edge 138+, also enable "Allow User Scripts" on the extension details page.
- Each release also attaches `agentscript-extension-firefox-X.Y.Z.xpi`, which is **unsigned** and only for temporary loading via `about:debugging` or offline builds — prefer the AMO listing for normal Firefox use.

### 2. Install the AgentScript CLI (host)

The extension only talks to the local host on `127.0.0.1:19420`; it does not bundle or install it.

- **Windows x64**: download `agentscript-windows-x64-setup.exe` from [GitHub Releases](https://github.com/libook/agentscript/releases/latest) and run it. It installs for the current user to `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe` (no admin rights needed). The installer is **not code-signed yet**: on the SmartScreen warning choose "More info" → "Run anyway".
- **macOS / Linux**: no official installer yet. With Rust installed, run `cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript` (replace `vX.Y.Z` with the latest release tag; the binary lands in `~/.cargo/bin/agentscript`).
- Keep the extension and CLI on the same major/minor version (both `0.7.x` today); they are released together. Verify GitHub downloads against `SHA256SUMS`.
- **Updating**: the host has no background auto-update. Run `agentscript upgrade --check` to check, then `agentscript upgrade` to update (automatic install on Windows x64; other platforms print the matching Cargo command), or run a newer installer. `agentscript --version` prints the current host version.

### 3. Pair once

```bash
agentscript pair
```

Open the printed link (valid for 5 minutes) in the browser where the extension is installed and click "Confirm connection". No account is needed; credentials stay on your machine.

### 4. Add scripts (capabilities)

Click the AgentScript toolbar icon to open the options page, then add `.agent.js` files or paste source. You can also open a page whose URL path ends in `.agent.js` (or paste a script URL) and use the install banner. Every script must be approved by you: the approval card shows its site scope, excluded sites, allowed HTTP methods and full code; updates show a line-level diff.

### Let your Agent drive

To let an Agent discover and call capabilities — and write new scripts — install the skill from [`skills/agentscript`](skills/agentscript/SKILL.md) using your Agent's skill-install feature. The Windows installer can also register it at `~/.agents/skills/agentscript` (opt-in, never overwriting an existing folder). The skill teaches an Agent to use `agentscript list` / `describe` / `run`, author `.agent.js` files, and install them only after you approve. It works with any Agent that can run local commands.

## Why AgentScript

- **Any website becomes a tool.** One reviewed `.agent.js` script adds one capability your Agent can call by id with JSON parameters — no custom integration for each site.
- **You stay in control.** Scripts enter only through your approval; the CLI call channel carries a capability id and parameters, never code. Disable or delete any capability at any time.
- **Scoped by design.** Every script declares the sites it may touch (`@match` / `@exclude`) and the HTTP methods it may use (`@methods`), and runs in a disposable tab limited to the page's own origin.
- **Local and private.** The extension connects only to `127.0.0.1`: no developer backend, no analytics or telemetry, no remote code. See the [Privacy policy](PRIVACY.md).
- **Works with your Agent.** A small JSON CLI designed for Agents, plus a skill documenting the calling and authoring workflow.

## Security & privacy

- **Code enters only through human approval.** Local file import, direct install from a URL, and config pack import all require you to confirm in an approval card or batch approval list; no "approved" state is stored. Code you write or edit yourself in the editor is authorized on save.
- **The call channel carries only a capability id and JSON parameters.** An Agent cannot execute arbitrary code out of thin air and cannot approve installations for you; it can only invoke capabilities you have installed and enabled.
- **Platform-enforced boundaries**:
  - **Site match / site exclude**: `@match` decides which pages a script may run on, and `@exclude` carves out exceptions. Entry rendering, the actual tab URL before injection, and `location.href` after injection are all checked against the same rules.
  - **Method whitelist**: `@methods` controls which HTTP methods a script may use (by default only `GET` and `HEAD`; once declared it is the complete whitelist).
  - **Same-origin network boundary**: requests made by the script itself may only target the current page's origin (matching scheme, host, and effective port). Cross-origin requests or undeclared methods are rejected before being sent (`PERMISSION_DENIED`), and scripts cannot relax this boundary through metadata.
  - **Disposable tab per invocation**: each call opens a fresh tab, runs, and closes; scripts share no state.
- **Auditable approval and log**: the approval card shows the site scope, exclusions, methods, and full code; when overwriting an existing script it additionally shows a field-by-field metadata comparison and a body diff. `list` / `describe` never expose `@match`/`@exclude`/`@methods` to the Agent. The invocation log is written by the extension and cannot be altered by the Agent.
- **Local data only**: scripts, settings, pairing credentials and the invocation log stay in the browser's local extension storage; the host keeps its state in `~/.agentscript/`. No data is sent to the developer or any third party. Details: [Privacy policy](PRIVACY.md) · [简体中文](PRIVACY.zh-CN.md).
- **Not a sandbox against deliberately malicious code**: the network boundary covers common request entry points, but you should still read the full code when approving. See [ADR-0021](docs/adr/0021-script-network-boundary-and-method-whitelist.md).

## Known limits

- Safari is not supported yet (planned for v2); Edge shares Chromium and has not been verified separately.
- Background tab timers are throttled by browsers to roughly 1 second; set `@visible true` for scripts that are timing-sensitive or rely on page timers.
- Scripts run in an isolated world with DOM access and same-origin requests only; there are no GM_* APIs, no cross-origin requests, and no access to page JS variables.
- Single-page capabilities: a full-page navigation during execution interrupts the script; multi-page flows are chained by the Agent across several capabilities.
- Host and extension require matching major and minor versions (patch may differ); on mismatch the extension keeps its credentials and enters the `incompatible` state — update either side to recover.

## CLI quick reference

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
| `agentscript upgrade [--check]` | Check for or install a host update (auto-install on Windows x64) |
| `agentscript --version` | Print the host version |
| `agentscript stop` | Stop the host daemon (the next real call starts it again) |

Key error codes: `HOST_NOT_INSTALLED` (the resolver could not find the host), `PERMISSION_DENIED` (request outside the origin boundary or undeclared method), `URL_MISMATCH`, `PAGE_NAVIGATED`, `PAGE_INCOMPATIBLE`, `TIMEOUT`, `SCRIPT_ERROR`, `RESULT_TOO_LARGE`, `INVOCATION_CANCELLED`, `EXECUTOR_OFFLINE`, `EXECUTOR_INCOMPATIBLE`, `CAPABILITY_NOT_FOUND`. See [User guide · Error codes](docs/user-guide.md#错误码) for the full table.

## Documentation

**For users**

- [User guide](docs/user-guide.md) (Chinese): installation, script format, approval and batch approval, library, config packs, invocation log, tasks page, error codes, troubleshooting, known limits
- [Privacy policy](PRIVACY.md) · [简体中文](PRIVACY.zh-CN.md)
- [Security policy](SECURITY.md) · [简体中文](SECURITY.zh-CN.md)
- [Glossary](GLOSSARY.md) (Chinese): precise meanings of capability, script, approval, invocation log, site match, host installer, resolver, and more
- [Firefox Add-ons listing](https://addons.mozilla.org/addon/agentscript/) (signed Firefox extension)

**For script authors and Agents**

- [`skills/agentscript`](skills/agentscript/SKILL.md): Agent skill for calling and authoring scripts (resolver scripts, calling flow, authoring rules)
- [`examples/`](examples/): installable demo scripts, config pack and a local demo site

**For developers and contributors**

- [Build and run from source](#build-and-run-from-source) and [write a capability](#writing-a-capability) below
- [Contributing](CONTRIBUTING.md) · [简体中文](CONTRIBUTING.zh-CN.md), [Maintainers](MAINTAINERS.md), [Development conventions](AGENTS.md) and [`docs/agents/`](docs/agents/) (testing rules, release checklist in [releasing.md](docs/agents/releasing.md))
- [Architecture decision records](docs/adr/): ADR-0001 to ADR-0026 (code/call separation, pairing channel, ephemeral pages, CSP-safe parsing, approval as an event, version compatibility, cancellation, network permissions, Rust host, host distribution, and more)
- [Third-party notices](THIRD_PARTY_NOTICES.md), [CHANGELOG](CHANGELOG.md)

## Build and run from source

For everyday use, install from the store and the CLI installer above. To build from source, run these commands from the **repository root** (Rust stable for the host; Node.js 22+ for the extension).

```bash
npm install
npm run build -w @agentscript/extension
cargo build --release -p agentscript   # produces target/release/agentscript (agentscript.exe on Windows)
cargo install --path crates/host       # optional: install into PATH (~/.cargo/bin) as `agentscript`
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

## Writing a capability

One capability = one `.agent.js` file: metadata block → `@schema` block → script body.

```js
// ==AgentScript==
// @name        get-item
// @namespace   agentscript-examples
// @description Read the title and price of one item on the demo site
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

## Components

| Component | Location | Responsibility |
|---|---|---|
| Host | `crates/host` | Local daemon + CLI implemented in Rust (single binary `agentscript`). Any `agentscript` command starts the daemon automatically (bound to `127.0.0.1:19420` only); it stores no scripts and caches no contracts, and needs no Node.js at runtime. |
| Executor | `packages/extension` | Browser extension (Chrome/Edge 135+, Firefox 136+, one codebase). The sole keeper and runner of scripts. |
| Core | `packages/core` | `.agent.js` parsing, `@match`/`@exclude` pattern validation, parameter validation (interpreted, CSP-safe, no `eval`). |

## Development

```bash
npm test                       # Rust host tests + all JS workspace tests
npm run test:host              # Rust host only: cargo test --workspace
npm test -w @agentscript/extension   # extension only
npm run demo                   # start the local demo site on 127.0.0.1:8787
```

Tests live next to the code: inline unit tests under `crates/host/src/` and integration tests under `crates/host/tests/` for the Rust host, and `packages/*/test/` for the extension and core; installable sample scripts are in `examples/`. Build outputs `packages/extension/dist/` and the Rust `target/` directory are git-ignored; rebuild the extension with `npm run build -w @agentscript/extension` and the host with `cargo build --release -p agentscript`.
