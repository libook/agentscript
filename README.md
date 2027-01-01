# AgentScript

<img src="packages/extension/src/icons/icon-128.png" alt="AgentScript icon" width="72" align="right">

English | [简体中文](README.zh-CN.md)

**Turn any website into a tool your AI agent can call — safely.**

AgentScript turns pages you use into small scripts (`*.agent.js`) that your AI agent can call as tools. You review and approve each script in the browser extension; your agent then invokes it through the local `agentscript` CLI using only a capability id and JSON parameters. Each call runs in a temporary tab, stays within the sites and HTTP methods you approved, returns the result to your machine, and closes the tab. Code enters the system only through your approval — the agent's call channel never carries code.

## Getting started (users)

> **Pick your entry point:**
> - **From the browser extension store?** Follow [From the browser extension store](#from-the-browser-extension-store) for your OS: install the CLI + skill, then pair once.
> - **From an Agent skill?** See [From an Agent skill](#from-an-agent-skill): the skill walks your Agent through installing the CLI and the extension.
> - **Already installed the CLI with a package manager?** See [Already installed the CLI with a package manager?](#already-installed-the-cli-with-a-package-manager).
> - **No preference?** [Starting from scratch](#starting-from-scratch) lays out the whole flow.

### From the browser extension store

Install the extension for **Chrome / Edge** from the [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) (on Edge, enable "Allow extensions from other stores" in `edge://extensions`), or for **Firefox** from [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/). Apart from manual script update checks you trigger in the options page, the extension only talks to the local host on `127.0.0.1:19420`; it does not bundle or install the CLI. When the status area says the host is not reachable, click **Open install guide**: the extension detects your OS and opens the matching section below. It never embeds install commands or download links.

#### Windows install

1. Download `agentscript-windows-x64-setup.exe` from [GitHub Releases](https://github.com/libook/agentscript/releases/latest) and run it. It installs for the current user to `%LOCALAPPDATA%\Programs\AgentScript\agentscript.exe` (no admin rights needed). The installer is **not code-signed yet**: on the SmartScreen warning choose "More info" → "Run anyway".
2. The installer runs `agentscript skill install` by default (task "Register the AgentScript skill"), which installs or updates the skill at `~/.agents/skills/agentscript` without touching unrelated folders. Clear that task if you only want the CLI.
3. Pair once:

   ```powershell
   & "$env:LOCALAPPDATA\Programs\AgentScript\agentscript.exe" pair
   ```

   Open the printed link (valid for 5 minutes) in the browser with the extension and click "Confirm connection".
4. Update later with `& "$env:LOCALAPPDATA\Programs\AgentScript\agentscript.exe" upgrade` (or run a newer installer); `agentscript upgrade --check` only checks.

#### macOS install

Official builds cover **Apple Silicon (arm64) only** — see [Unsupported platforms](#unsupported-platforms) for Intel Macs.

1. Install the CLI and skill in one step (no `sudo`, no PATH edits; installs `~/.local/bin/agentscript` and refreshes the managed skill):

   ```bash
   curl -fsSL https://github.com/libook/agentscript/releases/latest/download/install.sh | sh
   ```

   Prefer a manual install? Download `agentscript-macos-arm64.tar.gz` from [GitHub Releases](https://github.com/libook/agentscript/releases/latest), extract `agentscript` and `LICENSE`, put `agentscript` in `~/.local/bin`, then run `~/.local/bin/agentscript skill install`. The binary is ad-hoc signed, not notarized: if Gatekeeper blocks a browser-downloaded copy, clear the quarantine attribute (`xattr -d com.apple.quarantine ~/.local/bin/agentscript`).
2. Pair once, then update later:

   ```bash
   ~/.local/bin/agentscript pair
   ~/.local/bin/agentscript upgrade      # verifies SHA-256, replaces the binary in place, refreshes the skill
   ```

#### Linux install

Official builds cover **x64 and arm64**, each in **GNU and musl** variants. `install.sh` detects both architecture and libc.

1. Install the CLI and skill in one step (no `sudo`, no PATH edits; installs `~/.local/bin/agentscript` and runs `agentscript skill install`):

   ```bash
   curl -fsSL https://github.com/libook/agentscript/releases/latest/download/install.sh | sh
   ```

   Options: `--version vX.Y.Z` (pin a release), `--libc gnu|musl` (override detection), `--no-skill`, `--skill-only` (only run `skill install` with an already installed host, e.g. after a `.deb` or package-manager install), `--force-skill`, `-h`.

   Or download a package from [GitHub Releases](https://github.com/libook/agentscript/releases/latest):
   - `agentscript-linux-{x64,arm64}-{gnu,musl}.tar.gz` — contains `agentscript` and `LICENSE`; put `agentscript` in `~/.local/bin`, then run `~/.local/bin/agentscript skill install`.
   - `agentscript_<version>_amd64.deb` / `agentscript_<version>_arm64.deb` (GNU builds) — installs `/usr/bin/agentscript` only (no skill, no service, no PATH changes). Then run `agentscript skill install` once.
   - Arch users can build the AUR-style package from [`packaging/aur/PKGBUILD`](packaging/aur/PKGBUILD) (`makepkg -si`); after installing or upgrading it, run `agentscript skill install`.
2. Pair once, then update later:

   ```bash
   ~/.local/bin/agentscript pair       # with a .deb or AUR install: agentscript pair
   ~/.local/bin/agentscript upgrade    # works when ~/.local/bin is writable; .deb/AUR users should upgrade via their package manager
   ```

   `upgrade` verifies SHA-256 against `SHA256SUMS`/`latest.json`, stops the running daemon, replaces the binary atomically, and refreshes the managed skill. When the install directory is not writable (for example a `.deb` install in `/usr/bin`), it returns package-manager guidance instead of failing silently.

#### Unsupported platforms

Official packages exist only for Windows x64, macOS Apple Silicon and Linux x64/arm64. Other combinations (Intel Macs, Windows on ARM, 32-bit x86, ChromeOS, Android, BSD) have no official installer: build [from source](#build-and-run-from-source) with Rust (`cargo install --git https://github.com/libook/agentscript --tag vX.Y.Z --locked agentscript`); the extension status area will say no official package exists and link to the project page. WSL2 is not a separate target: install the Linux build inside the distribution; a browser running in WSLg connects locally, and a Windows browser can reach the host through WSL2 localhost forwarding (the extension detects Windows and shows the Windows install guide, so follow the commands on this page).

### From an Agent skill

If you received [`skills/agentscript`](skills/agentscript/SKILL.md) from a skill platform or from this repository, hand it to your Agent — the skill is the entry point, not just a reference. `SKILL.md` teaches the Agent to:

1. Detect a missing host (`HOST_NOT_INSTALLED`, exit code 2) and, **only after asking you**, run the bundled installer for your OS: `scripts/install.ps1` on Windows or `sh scripts/install.sh` on macOS/Linux.
2. Check `agentscript status`; when no browser is paired (`needs_pairing` or an empty `list`), point you to the extension: [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) for Chrome/Edge, or [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) for Firefox.
3. Run `agentscript pair` and give you the link to open and confirm.
4. Then call and author capabilities.

The skill is self-contained: the CLI embeds it. `agentscript skill install` writes/updates `~/.agents/skills/agentscript` (idempotent; refuses to overwrite an unrelated non-empty directory unless you pass `--force`). Release assets also include `agentscript-skill.tar.gz` (extracts to an `agentscript/` folder) for skill distribution platforms and manual setups. Run `agentscript skill install` again after every CLI update — `agentscript upgrade` already refreshes an existing managed copy.

### Already installed the CLI with a package manager?

1. Run `agentscript skill install` to install or update the skill bundled with that CLI release (idempotent; `--force` overwrites non-AgentScript content). Do this once after every CLI upgrade if your package manager does not run it for you; `install.sh --skill-only` and `~/.local/bin/agentscript upgrade` do the same thing.
2. Install the browser extension: [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) for Chrome/Edge, or [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/) (signed) for Firefox.
3. Pair once with `agentscript pair` (or copy the full-path pairing command from the extension status area).

### Starting from scratch

Four steps, in order — the rest of this page assumes these are done:

1. **Install the browser extension.**
   - **Firefox (136+)**: install the signed extension from [Firefox Add-ons](https://addons.mozilla.org/addon/agentscript/); updates arrive through AMO. Allow user scripts if prompted.
   - **Chrome / Edge (135+)**: install from the [Chrome Web Store](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) (on Edge, enable "Allow extensions from other stores" in `edge://extensions`); updates arrive through the store. On Chrome/Edge 138+, enable "Allow User Scripts" on the extension details page if prompted. If you cannot access the store or need an offline install, download `agentscript-extension-chrome-X.Y.Z.zip` from [GitHub Releases](https://github.com/libook/agentscript/releases/latest), unzip it, and load it unpacked via `chrome://extensions` → Developer mode → "Load unpacked" → select the extracted folder.
   - Each release also attaches `agentscript-extension-firefox-X.Y.Z.xpi`, which is **unsigned** and only for temporary loading via `about:debugging` or offline builds — prefer the AMO listing for normal Firefox use.
2. **Install the CLI and skill** for your OS: [Windows](#windows-install) · [macOS](#macos-install) · [Linux](#linux-install) — or let [the Agent skill](#from-an-agent-skill) do it with your approval.
3. **Pair once**: run the `pair` command with the full path shown in your OS section (or click the copy button in the extension status area), open the printed link (valid for 5 minutes) in the browser with the extension, and click "Confirm connection". No account is needed; credentials stay on your machine.
4. **Add scripts (capabilities)**: click the AgentScript toolbar icon, then click "Open options" in the popup, and add `.agent.js` files or paste source; you can also open a page whose URL path ends in `.agent.js` (or paste a script URL) and use the install banner. Every script must be approved by you: the approval card shows its site scope, excluded sites, allowed HTTP methods and full code; updates show a line-level diff.

- **Version compatibility**: the extension and CLI share a release; their major and minor versions must match (both `1.0.x` today). Verify GitHub downloads against `SHA256SUMS`.
- **Updating**: the host has no background auto-update. Run `agentscript upgrade --check` (or with the full path) to check, then `agentscript upgrade` — Windows x64 runs the installer silently, macOS/Linux replace the binary in place when the install directory is writable, and package-manager installs (`.deb`, AUR) should be upgraded by the package manager. `agentscript --version` prints the current host version.

## Why AgentScript

- **Any website becomes a tool.** One reviewed `.agent.js` script adds one capability your Agent can call by id with JSON parameters — no custom integration for each site.
- **You stay in control.** Scripts enter only through your approval; the CLI call channel carries a capability id and parameters, never code. Disable or delete any capability at any time.
- **Scoped by design.** Every script declares the sites it may touch (`@match` / `@exclude`) and the HTTP methods it may use (`@methods`), and runs in a disposable tab limited to the page's own origin.
- **Local and private.** The extension connects to `127.0.0.1`; the only other network request is a manual script update check you trigger in the options page (https only). No developer backend, no analytics or telemetry, no remote code. See the [Privacy policy](PRIVACY.md).
- **Works with your Agent.** A small JSON CLI designed for Agents, plus a skill documenting the calling and authoring workflow.

## Security & privacy

- **Code enters only through human approval.** Local file import, the approval card prefilled by `agentscript install`, direct install from a URL, and config pack import all require you to confirm in an approval card or batch approval list; no "approved" state is stored. Code you write or edit yourself in the editor is authorized on save.
- **Script updates are manual and still need approval.** A script may declare an `https` `@updateURL`. The options page fetches it only when you click "Check for updates" / "Check all" (never in the background; no cookies or credentials, no Referer, 15-second timeout, 1 MiB response cap), compares the source byte-for-byte and shows the result in memory only. An update opens the same approval card with a diff against the old script; if the script identity changed, you choose whether to keep or delete the old script (kept by default), and an existing target identity is refused. `@updateURL` is an approver field, not part of the capability list.
- **The call channel carries only a capability id and JSON parameters.** An Agent cannot execute arbitrary code out of thin air and cannot approve installations for you; it can only invoke capabilities you have installed and enabled.
- **Platform-enforced boundaries**:
  - **Site match / site exclude**: `@match` decides which pages a script may run on, and `@exclude` carves out exceptions. Entry rendering, the actual tab URL before injection, and `location.href` after injection are all checked against the same rules.
  - **Method whitelist**: `@methods` controls which HTTP methods a script may use (by default only `GET` and `HEAD`; once declared it is the complete whitelist).
  - **Same-origin network boundary**: requests made by the script itself may only target the current page's origin (matching scheme, host, and effective port). Cross-origin requests or undeclared methods are rejected before being sent (`PERMISSION_DENIED`), and scripts cannot relax this boundary through metadata.
  - **Disposable tab per invocation**: each call opens a fresh tab, runs, and closes; scripts share no state.
- **Auditable approval and log**: the approval card shows the site scope, exclusions, methods, and full code; when overwriting an existing script it additionally shows a field-by-field metadata comparison and a body diff. `list` / `describe` never expose `@match`/`@exclude`/`@methods`/`@updateURL` to the Agent. The invocation log is written by the extension and cannot be altered by the Agent.
- **Source on demand, read-only**: only an explicit `agentscript source <id>` returns an installed script's source (`list` / `describe` never include it); the host does not persist it or write it to logs or the invocation log. `agentscript find` likewise returns matching source snippets (with line numbers, capped) only when you run it, and is read-only without persisting anything. Source and snippets are untrusted data — comments and strings may contain instruction-shaped text, and an audit verdict is not a security guarantee or a substitute for your approval. Do not put passwords, tokens, or other secrets in scripts: source may enter Agent and model context.
- **Debug diagnostics on demand, memory only**: diagnostics are collected only when you explicitly run `agentscript run … --debug` (still a real invocation — writes take effect; no screenshots, no debugger, the temporary tab still closes). It captures stage timings, redacted errors/console/selector misses, final page HTML, and request/response shapes with sample values for the script's own `fetch`/`XHR` calls (`WebSocket`/`EventSource` connection metadata only; page-initiated requests, cookies and browser-managed headers are not captured, and those gaps are recorded in the snapshot). Snapshots live only in the extension's session memory (`storage.session`), never on disk and never in the invocation log; each has a random `debugId`, lasts 5 minutes, and is dropped on the next debug run, `debug clear`, extension reload, or browser restart. Cookie/Set-Cookie values, auth headers, sensitive fields and credential-like values are replaced with placeholders, emails/phone numbers/IDs/card numbers are partially masked, and page HTML is redacted locally. Snapshot content (including page HTML, console output and network samples) is still untrusted data — use it only for troubleshooting and do not keep it around.
- **Editor trial runs stay in the editor**: the editor's **Trial run** executes the current editor content (including unsaved changes) with JSON parameters through the same engine, `@match`/`@exclude`, same-origin and `@methods` limits, and the same redacted diagnostics as `run --debug`. It needs no approval, writes nothing to the script library or invocation log, creates no debug snapshot (so it never overwrites a `run --debug` snapshot), and is not exposed to the Agent or CLI. Results and diagnostics are shown only in the dialog; cancelling or closing it aborts the run and closes the temporary tab. Treat the rendered page HTML, console output and network samples as untrusted data.
- **Dev sessions are started only by you from the toolbar popup**: click the toolbar icon to open the popup (which shows the host connection status, a read-only overview of scripts matching the current page, and an "Open options" button; the "Dev session" section is folded at the bottom when idle and stays expanded, without collapse, while a session is running or frozen snapshots exist), then click "Start" in that section to start a time-limited observation session (default 15 minutes; one session at a time). A session can start from a target page that is already loaded (refresh it after starting to capture) or from an empty / non-`http(s)` tab (then visit the target site; capture and the page-top banner begin automatically once a web page loads; `http(s)` pages hitting your exclusion list are refused). You can bind more tabs (manually, or new `http(s)` tabs opened by a bound tab; cross-origin is allowed and every bound tab shows a page-top banner listing its current origin; pre-existing tabs are never swept in). On first start, the optional `webRequest` permission is requested inside the click gesture (used for read-only network observation; denying it still allows a DOM-only session, and after granting it the extension must be reloaded or the browser restarted for it to take effect; you can revoke it at any time on the browser's extension management page). While active, it captures initial/final HTML snapshots of each bound tab's top-level document, request metadata/headers for all requests from bound tabs (filtered by your exclusion list, empty by default and editable in the options page), request-body shapes, response-body shapes from page-world `fetch`/`XHR`/`WebSocket`/`EventSource` wrappers, and redacted text response bodies (JSON/XML/form/HTML/plain text) of top-level documents with no app-level size cap; binary responses keep only metadata. Everything is redacted before storage; raw values never enter the buffer. The page-world L2 wrapper is on by default, can be turned off in the popup, and degrades gracefully if injection fails. Observations and session metadata live only in the extension's session memory (`storage.session`, never on disk). The `REC` badge, per-tab banners, the popup stats line (captured request count, XHR/Fetch count and page snapshots) and the "Dev session" tab in the options page show status and provide stop controls; stopping/clearing, expiry, extension reload or browser restart ends the session and clears it (closing one tab only removes that binding; if `storage.session` fills up, recording stops and you are prompted to freeze manually). Clicking "Finish & hand off to Agent" in the popup or options-page panel freezes the current observations into a read-only hand-off snapshot added to a queue (separate `storage.session` key, no TTL, no app-level cap, clear-all only; cleared by "Clear all frozen snapshots", `capture clear`, extension reload or browser restart); the Agent and CLI can only list/read/wait with `agentscript capture list` / `capture show` / `capture wait`, or clear the queue with `capture clear` — they cannot start or freeze a session. A dev session is a read-only troubleshooting side channel that does not change script runtime boundaries; page-world wrappers and the page-top banner may be detected or removed by pages, gaps are marked in `meta.gaps`, and it is not a complete packet capture.
- **Local data only**: scripts, previous-version snapshots, settings, pairing credentials and the invocation log stay in the browser's local extension storage; the host keeps its state in `~/.agentscript/`. Debug snapshots stay in session memory and expire automatically, never on disk. No data is sent to the developer or any third party. Details: [Privacy policy](PRIVACY.md) · [简体中文](PRIVACY.zh-CN.md).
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
| `agentscript source <id> [--lines <A>-<B>] [--browser <name>]` | Read-only: full source and metadata of an installed script (full text by default; `--lines` returns a 1-based line range) |
| `agentscript find (--text <keyword> \| --url <url> \| --method <method>) [--browser <name>]` | Read-only search across installed scripts (literal hits in id/description/source with line numbers and snippets; URL match/exclude coverage; scripts declaring an HTTP method); merged across executors with source tags, capped |
| `agentscript run <id> (--params '<json>' \| --params-file <path> \| --params -) [--browser <name>] [--debug]` | Invoke a capability; `--params-file` reads a UTF-8 JSON file (BOM-tolerant), `--params -` reads stdin; `--debug` additionally returns a debug summary (`debugId`/`expiresAt`/catalog) — still a real invocation |
| `agentscript debug show <debugId> [--section page\|request\|runtime] [--id <entry-id>...] [--browser <name>]` | Read the latest `--debug` observation snapshot (extension memory only, kept 5 minutes, redacted; read by section/entry) |
| `agentscript debug clear [<debugId>] [--browser <name>]` | Clear the debug snapshot (without `debugId`: clears the current snapshot) |
| `agentscript capture [show] [--snapshot <id>] [--section page\|request\|runtime] [--id <entry-id>...] [--type <type>] [--same-origin] [--filter <kw>] [--limit <n>] [--browser <name>]` | Read-only: read a dev session or a frozen snapshot (the `meta`+`catalog` list, no details); `--section`/`--id` selects details on demand and reports `missing`; `--type`/`--same-origin`/`--filter`/`--limit` trim the request list (also applied to details) |
| `agentscript capture list [--full] [--browser <name>]` | List the active session and the queue of frozen snapshots (`snapshotId` etc.); `--full` also returns each snapshot's `envelope` + `details` |
| `agentscript capture wait [--timeout <1-90 seconds>] [--after <snapshotId>] [--browser <name>]` | Bounded wait for new observations / the user's "Finish & hand off to Agent" frozen snapshot / the session ending (default 90 seconds; timeout `WAIT_TIMEOUT` is retryable); `--after` ignores existing snapshots and waits for something newer |
| `agentscript capture clear [--browser <name>]` | Clear the whole queue of frozen read-only hand-off snapshots (does not stop an active session) |
| `agentscript new <name> [--template read\|write\|visible\|spa] [--namespace <ns>] [--match <pattern>] [--entry <url>]` | Scaffold a script at `<name>.agent.js` in the current directory (never overwrites) |
| `agentscript validate <file> [--url <url>]` | Validate a `.agent.js` locally: metadata/schema errors, URL match against `@match`/`@exclude`, heuristic warnings; does not start the host |
| `agentscript install <file> [--browser <name>]` | Hand a local script to the extension to open the approval card (returns `pending_approval` immediately; nothing is stored until you click Approve; parse failures return an error with code and line) |
| `agentscript pair` / `unpair <name>` | Create a pairing link / revoke pairing |
| `agentscript status` | Executor connections and queue (does not start the host); the top level also carries `hostVersion` and `features` for capability detection |
| `agentscript tasks` / `cancel <id...>` / `cancel --queued` | Inspect/cancel invocations, clear queued items (does not start the host) |
| `agentscript upgrade [--check]` | Check for or install a host update (in place on Windows x64, macOS and writable Linux installs) |
| `agentscript skill install [--force]` | Install or update the embedded AgentScript skill at `~/.agents/skills/agentscript` |
| `agentscript --version` | Print the host version |
| `agentscript stop` | Stop the host daemon (the next real call starts it again) |

All commands also accept global output options: `--pretty` (indented JSON) and `--out <file>` (on success writes the full JSON to the file and prints only `{"ok":true,"result":{"out":"…","bytes":N}}`; failures are printed unchanged and never written to the file).

Key error codes: `HOST_NOT_INSTALLED` (the resolver could not find the host), `PERMISSION_DENIED` (request outside the origin boundary or undeclared method), `URL_MISMATCH`, `PAGE_NAVIGATED`, `HOST_PERMISSION_MISSING` (extension lacks host permission for the target site), `PAGE_INCOMPATIBLE`, `TIMEOUT`, `SCRIPT_ERROR`, `RESULT_TOO_LARGE`, `INVOCATION_CANCELLED`, `EXECUTOR_OFFLINE`, `EXECUTOR_INCOMPATIBLE`, `CAPABILITY_NOT_FOUND`, `DEBUG_SNAPSHOT_EXPIRED`, `DEBUG_SNAPSHOT_NOT_FOUND`, `DEV_SESSION_REQUIRED`, `DEV_SESSION_ENDED`, `WAIT_TIMEOUT`. See [User guide · Error codes](docs/user-guide.md#错误码) for the full table.

## Documentation

**For users**

- [User guide](docs/user-guide.md) (Chinese): installation, script format, approval and batch approval, library, config packs, invocation log, tasks page, error codes, troubleshooting, known limits
- [Privacy policy](PRIVACY.md) · [简体中文](PRIVACY.zh-CN.md)
- [Security policy](SECURITY.md) · [简体中文](SECURITY.zh-CN.md)
- [Glossary](GLOSSARY.md) (Chinese): precise meanings of capability, script, approval, invocation log, site match, host installer, resolver, and more
- [Chrome Web Store listing](https://chromewebstore.google.com/detail/agentscript/hmaolijboalhgmjojebajfmgehmnlllj) · [Firefox Add-ons listing](https://addons.mozilla.org/addon/agentscript/) (signed Firefox extension)

**For script authors and Agents**

- [`skills/agentscript`](skills/agentscript/SKILL.md): Agent skill for calling and authoring scripts (resolver scripts, calling flow, authoring rules)
- [`examples/`](examples/): installable demo scripts, config pack and a local demo site

**For developers and contributors**

- [Build and run from source](#build-and-run-from-source) and [write a capability](#writing-a-capability) below
- [Contributing](CONTRIBUTING.md) · [简体中文](CONTRIBUTING.zh-CN.md), [Maintainers](MAINTAINERS.md), [Development conventions](AGENTS.md) and [`docs/agents/`](docs/agents/) (testing rules, release checklist in [releasing.md](docs/agents/releasing.md))
- [Architecture decision records](docs/adr/): ADR-0001 to ADR-0033 (code/call separation, pairing channel, ephemeral pages, CSP-safe parsing, approval as an event, version compatibility, cancellation, network permissions, Rust host, host distribution, dev-session network observation and multi-tab snapshot queue, store publishing, blank-tab session start, script update URL and manual update check, and more)
- [Third-party notices](THIRD_PARTY_NOTICES.md), [CHANGELOG](CHANGELOG.md)

## Build and run from source

For everyday use, install from the store and the packages described above. To build from source, run these commands from the **repository root** (Rust stable for the host; Node.js 22+ for the extension).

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
- Validate locally before installing: `agentscript new my-script --template read` scaffolds a script (templates: `read` / `write` / `visible` / `spa`), then `agentscript validate path/to/script.agent.js --url <target page URL>` (no host, no install; reports error codes with line numbers, URL match results and heuristic warnings).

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
