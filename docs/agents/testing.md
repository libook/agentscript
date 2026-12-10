# Testing

All test material lives next to the code it tests. Nothing test-related belongs in
`.scratch/` — that directory is for issues and acceptance notes only.

## Running

```sh
npm test                              # all workspaces
npm test -w @agentscript/extension    # one package
node --test packages/extension/test/config-pack.test.js   # one file
```

## Where things live

| Path | What goes there |
| --- | --- |
| `packages/*/test/*.test.js` | The tests themselves, one file per unit. |
| `packages/*/test/fixtures/` | Fixtures read from disk (config packs, malformed sources, golden files). |
| `examples/` | Sample capabilities the user can install directly, plus the demo site on `127.0.0.1:8787`. `examples.test.js` parses every one, so a broken example fails the suite. |
| `.scratch/` | Issues, specs, acceptance notes. **No fixtures, no scratch scripts.** |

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
  counterpart. When you add one of those, update the guard in the same commit.
- **Match the browser, not the test harness.** Node's `ws` package re-emits `close` on a
  failed connection; browsers do not. Anything about connection failure has to be tested
  with the runtime's built-in `WebSocket`, or the test is green for the wrong reason.
