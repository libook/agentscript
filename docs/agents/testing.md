# Testing

All test material lives next to the code it tests. Nothing test-related belongs in
`.scratch/` — that directory holds historical design notes and acceptance records only.

## Running

```sh
npm test                                # Rust host workspace + all JS workspaces
npm run test:host                       # Rust host only (cargo test --workspace)
npm test -w @agentscript/extension      # extension only
cargo test -p agentscript             # host crate directly
node --test packages/extension/test/config-pack.test.js   # one JS file
```

## Where things live

| Path | What goes there |
| --- | --- |
| `crates/host/src/**` | Inline unit tests (`#[cfg(test)]`) next to the module they test (protocol, script parser, utils, daemon state helpers). |
| `crates/host/tests/` | Rust integration tests: `daemon.rs` (HTTP IPC, WebSocket executor protocol, state machine), `cli.rs` (real binary, random port + temp state dir), `upgrade.rs` (`agentscript upgrade` against a local mock download server, injected stop/launch hooks), `version.rs` (version sync guard), shared helpers in `tests/common/mod.rs`. |
| `packages/*/test/*.test.js` | Extension and core tests, one file per unit. |
| `scripts/extension-assets.test.mjs` | Release tooling test for the extension zip/xpi packager (ZIP structure, determinism, version checks, stale artifact cleanup); run by the root `npm test`. |
| `scripts/store-submit.test.mjs` | Release tooling test for the extension store submitter (Chrome Web Store / AMO pre-check skip, upload → poll → publish, AMO source archive multipart, warnings/timeouts, dry-run, secret redaction); run by the root `npm test`. |
| `packages/extension/test/fake-host.js` | In-memory fake host speaking the wire protocol, used by extension `channel`/`e2e` tests. It is not a second host implementation; real host behavior is covered under `crates/host/tests/`. |
| `packages/*/test/fixtures/` | Fixtures read from disk (config packs, malformed sources, golden files). |
| `examples/` | Sample capabilities the user can install directly, plus the demo site on `127.0.0.1:8787`. `examples.test.js` parses every one, so a broken example fails the suite. |
| `.scratch/` | Historical specs and acceptance notes (archive; new issues live in GitHub Issues). **No fixtures, no scratch scripts.** |

Read a fixture with `new URL('./fixtures/x.json', import.meta.url)` so it works from any
working directory, and keep each fixture next to the package whose tests use it.

## Conventions

- **A fixture without a test is dead weight.** If nothing imports it, it will rot and
  nobody will notice. Either wire it into a test or delete it.
- **Prefer the real thing.** A fixture captured from an actual export/run (like
  `packages/extension/test/fixtures/pack-with-broken.json`) catches format drift that
  hand-built strings never will.
- **Guard rails are source scans.** `locales`, `tokens`, `options-dom`, `error-text` read
  the source and fail when a new string key, error code, colour, or font size lacks its
  counterpart. `error-text` scans both `packages/core/src/index.js` and
  `crates/host/src/*.rs` (protocol code table, parser throw sites, host error codes). When
  you add one of those, update the guard in the same commit.
- **Keep the two hosts independent.** The extension (JS) and host (Rust) no longer share
  `@agentscript/core` source; parser rules and error text stay aligned through fixtures,
  the source-scan guards, and the extended tests on both sides.
- **Match the browser, not the test harness.** Node's `ws` package re-emits `close` on a
  failed connection; browsers do not. Anything about connection failure has to be tested
  with the runtime's built-in `WebSocket`, or the test is green for the wrong reason.
- **Version sync is a test.** `crates/host/tests/version.rs` asserts the host crate version,
  `HOST_VERSION`, root/core/extension `package.json`, the extension's `@agentscript/core`
  dependency range, both extension manifests, and the matching `package-lock.json` entries
  agree and are three-part `X.Y.Z`. Release steps (including lockfile refresh, extension
  rebuild, notices regeneration and tags) are in `docs/agents/releasing.md`; when you add a
  new version declaration anywhere, add it to that test and the checklist in the same commit.
