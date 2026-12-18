## Agent skills

### Issue tracker

Issues live in this repository's GitHub Issues and are managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default GitHub label strings for the five canonical triage roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: `GLOSSARY.md` at the root and `docs/adr/`. See `docs/agents/domain.md`.

### Testing

Test material sits next to the code: `crates/host/src/` inline unit tests and `crates/host/tests/`
integration tests for the Rust host, `packages/*/test/` for extension and core tests (with
`packages/*/test/fixtures/` for anything read from disk), `examples/` for installable samples.
Run `npm test` for the Rust workspace plus all JS workspaces, or `npm run test:host` for the host
only. See `docs/agents/testing.md`.

### Releases and versioning

Version numbers live in several files (host `Cargo.toml`, root/core/extension `package.json`,
both extension manifests, lockfiles, and `CHANGELOG.md`). Treat them as one synchronized
release surface: update every location in the same release commit, run the checks, rebuild
the extension, and tag the release. Follow the full checklist in `docs/agents/releasing.md`.
