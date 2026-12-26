# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `e5aa6d3`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A2 通过，A3 进行中
- B 连接所有权 · 待开始
- C 会话生命周期 · 待开始
- D 消息与业务 · 待开始
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## A3 · 文件续传写盘屏障

仅在 tests/files/file-transfers.spec.ts 补时序保护，原 FileTransfers 的 Job 持写盘队列和确认偏移。注入写入延迟并连续换通道，验证迟到的旧回调、方向和摘要，确保只在当前通道报告已持久化的字节。不改线格式、存储或状态规则。运行 npm run check:tests、文件专项和 git diff --check。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
