# 参与贡献

[English](CONTRIBUTING.md) | 简体中文

感谢你愿意改进 AgentScript。项目是社区维护的开源项目，采用 [MIT 许可](LICENSE)。

- 发现安全问题：不要开公开 issue，按 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) 私密报告。
- 报 bug 或提功能建议：使用仓库的 issue 表单；写清环境、复现步骤与实际输出（`agentscript` 命令的 stdout JSON、扩展状态区或相关日志）。
- 提交代码：直接开 Pull Request，并在描述里说明动机、改动范围和验证方式。

## 开发环境

需要 Rust 工具链（stable）与 Node.js 22+（仅用于构建扩展与跑扩展测试，宿主运行时不需要 Node.js）。

```bash
npm install                                  # 扩展构建与测试依赖
npm test                                     # cargo test --workspace + 各 JS 工作区测试
npm run build -w @agentscript/extension      # 构建 packages/extension/dist
npm run notices                              # 依赖变化后刷新 THIRD_PARTY_NOTICES.md
```

架构约定见 `AGENTS.md`、`GLOSSARY.md` 与 `docs/adr/`，测试与文档规则见 `docs/agents/`。行为、协议或术语的改动先看对应 ADR/术语表，必要时新增或修订 ADR 并同步 `GLOSSARY.md`。

## 讨论与评审

社区空间（issue、PR 评论、讨论区）只围绕项目本身的技术问题：代码、文档、设计取舍与使用问题。

- 就事论事：说明具体场景、期望行为与可复现的证据，不针对个人。
- 保持技术导向：不发起与项目无关的政治、意识形态或人身攻击内容，也不要把这类内容带进代码、文档或提交信息。
- 维护者可以编辑、锁定或关闭偏离主题、重复或无信息量的讨论；被关闭不代表结论不可更改，补充新证据后可重新提出。

## Pull Request 约定

- 一个 PR 聚焦一件事；附带必要的测试或说明为什么不需要测试。
- 改动用户可见行为时同步更新文档（README、`docs/user-guide.md`、`skills/agentscript/`），并在 `CHANGELOG.md` 记录。
- 改动版本声明、依赖或发布相关文件时，按 [docs/agents/releasing.md](docs/agents/releasing.md) 检查清单执行。
- 提交前确认 `npm test` 通过；改了扩展源码时再跑一次 `npm run build -w @agentscript/extension`。

## 贡献许可

向本项目提交 Issue、Pull Request 或其他形式的贡献，即表示你同意该贡献按本仓库的 MIT 许可提供。
