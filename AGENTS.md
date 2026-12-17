## Agent skills

### Issue tracker

Issues live as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`) recorded as `Status:` lines. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout: `GLOSSARY.md` at the root and `docs/adr/`. See `docs/agents/domain.md`.

### Testing

Test material sits next to the code: `crates/host/src/` inline unit tests and `crates/host/tests/`
integration tests for the Rust host, `packages/*/test/` for extension and core tests (with
`packages/*/test/fixtures/` for anything read from disk), `examples/` for installable samples.
Run `npm test` for the Rust workspace plus all JS workspaces, or `npm run test:host` for the host
only. See `docs/agents/testing.md`.
