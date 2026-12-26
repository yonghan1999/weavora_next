# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `e15ee55`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E5b 通过，E6 进行中
- F 总体验收 · 待开始

## E6 · 可复跑的边界与热点报告

只改 scripts/architecture-report.mjs 及必要的本地报告测试。利用现有 TypeScript 语法树和 Git 快照，补充适配器到界面或引擎的边界、契约回引和 RTC 主表写入口的可观察结果。保持基线计数、固定历史和源码不变，不加依赖、阈值或 CI 规则。用 node --check、Prettier、固定基线和工作树双跑对照、人工注入反例和 git diff --check 验证。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
