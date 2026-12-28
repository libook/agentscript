# Source code for the AgentScript Firefox extension

This archive is a snapshot of the AgentScript repository at the release tag that
produced the submitted XPI. It is provided so the extension package can be
rebuilt and compared with the uploaded file.

## What is in this archive

Only these paths are needed to build the Firefox extension:

- `packages/extension/` — extension source (`src/`), build script (`build.js`),
  icon rasterizer (`scripts/make-icons.mjs`) and tests
- `packages/core/` — shared parser/utilities bundled into the extension
- `package.json`, `package-lock.json` — npm workspaces and pinned build dependencies
- `scripts/extension-assets.mjs` — deterministic ZIP/XPI packager used for the release asset

Everything else (`crates/` — the local Rust host, `skills/`, `docs/`, `examples/`,
`.scratch/`, `.github/`) is not part of the extension package and is not needed
for the build.

## Build environment

- Node.js 22 (or newer) and npm
- No Rust toolchain, no system libraries, no network access beyond `npm ci`
- The icon rasterizer (`packages/extension/scripts/make-icons.mjs`) has no
  third-party dependencies; it writes PNG files with Node's built-in `zlib`
- Build dependencies are pinned by `package-lock.json` (esbuild and CodeMirror
  are installed by `npm ci`)

## Reproducing the submitted XPI

Run from the repository root (`<version>` is the version in `package.json`,
matching `packages/extension/src/manifest.firefox.json`):

    npm ci
    npm run build -w @agentscript/extension
    node scripts/extension-assets.mjs --dir dist/amo --version <version>

`dist/amo/agentscript-extension-firefox-<version>.xpi` is the package that was
submitted to addons.mozilla.org. The packager is deterministic (entries sorted
by name, fixed 1980-01-01 timestamps, fixed permissions, deflate level 9 or
stored), so the generated XPI should match the uploaded file byte for byte
(compare `sha256sum`).

## Build notes

- `options.js`, `popup.js` and `pair-listener.js` are bundled and minified by
  esbuild (`minify: true`, `format: "esm"`).
- `background.js` is bundled as an IIFE (`format: "iife"`) and is not minified.
- `packages/extension/src/manifest.firefox.json` is copied to `manifest.json`;
  `_locales/` and `icons/` are copied as-is (icons are regenerated from the SVG
  sources by `make-icons.mjs` during the build).
- No code is fetched or generated from remote sources at build time.
