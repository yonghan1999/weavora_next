# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `6988e48`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0 通过，A1 进行中
- B 连接所有权 · 待开始
- C 会话生命周期 · 待开始
- D 消息与业务 · 待开始
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## A1 · 连接与交接故障测试

目标是在原 Room、Link、PathSwitch 上验证换线失败、交接、旧关闭与并行通道迁移。只新增 tests/rtc 专项，保留所有原断言，不改产品。状态仍归 Room 与 Link。下一步核对迁移时序，用受控计时及故障注入补测。完成条件为 npm run check:tests、专项 Playwright 与 git diff --check 通过。未提交内容仅本批快照。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
