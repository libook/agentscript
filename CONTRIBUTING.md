# Contributing

English | [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for helping improve AgentScript. This is a community-maintained open-source project released under the [MIT License](LICENSE).

- Reporting a security issue: do not open a public issue; report it privately as described in [SECURITY.md](SECURITY.md).
- Reporting bugs or suggesting features: use the repository's issue forms and include your environment, reproduction steps, and actual output (the stdout JSON from `agentscript` commands, the extension status area, or relevant logs).
- Contributing code: open a Pull Request and explain the motivation, scope, and how you verified it.

## Development setup

You need a Rust toolchain (stable) and Node.js 22+ (only for building and testing the extension; the host needs no Node.js at runtime).

```bash
npm install                                  # dependencies for building and testing the extension
npm test                                     # cargo test --workspace + all JS workspace tests
npm run build -w @agentscript/extension      # builds packages/extension/dist
npm run notices                              # refresh THIRD_PARTY_NOTICES.md after dependency changes
```

Architecture conventions live in `AGENTS.md`, `GLOSSARY.md`, and `docs/adr/`; testing and documentation rules are in `docs/agents/`. For changes to behavior, protocol, or terminology, read the relevant ADR/glossary first, add or revise an ADR when needed, and keep `GLOSSARY.md` in sync.

## Discussion and review

Community spaces (issues, PR comments, discussions) are for technical topics about the project itself: code, documentation, design trade-offs, and usage questions.

- Focus on the issue: describe the concrete scenario, expected behavior, and reproducible evidence; do not target people.
- Keep it technical: do not bring unrelated political, ideological, or personal-attack content into discussions, code, docs, or commit messages.
- Maintainers may edit, lock, or close off-topic, duplicate, or low-signal threads. A closed thread is not necessarily a final decision — re-open it with new evidence.

## Pull Request conventions

- Keep one PR focused on one change; include the necessary tests or explain why none are needed.
- When changing user-visible behavior, update the docs (README, `docs/user-guide.md`, `skills/agentscript/`) and add a `CHANGELOG.md` entry.
- When changing version declarations, dependencies, or release-related files, follow the checklist in [docs/agents/releasing.md](docs/agents/releasing.md).
- Make sure `npm test` passes before submitting; if you changed extension sources, also run `npm run build -w @agentscript/extension`.

## Contribution licensing

By submitting an issue, Pull Request, or any other contribution to this project, you agree that your contribution is provided under the repository's MIT License.
