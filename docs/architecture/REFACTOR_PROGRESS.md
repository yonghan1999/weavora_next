# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `20fcf67`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E4b 通过，E5a 进行中
- F 总体验收 · 待开始

## E5a · 主站响应与浏览器契约

检查 src/account/accountResponse.ts、account.ts、rooms/roomLease.ts 和现有测试夹具。先在 tests/account 加对照测试，记录真实主站回环的 open/claim/follow/renew 与浏览器不合规字段拒绝。验证由 validResponse 负责，保留路径、鉴权及默认接受范围。运行 npm run check:tests、tsc、Prettier 和 Playwright 专项，确认未改生产代码且逐项通过。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
