# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `2ea3193`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E6 通过
- F [总体验收](evidence/F.md) · F1–F3 通过，F4 全量回归待运行

## F4 · 全量回归和本地 TURN

主执行者核对候选与 F1 仅测试、工具和交接差异。使用同版 Rust 主站和独立回环 coturn，以 1 worker、--forbid-only、list,json 全量运行 node tests/with-coturn.mjs，另按仓库校验 TURN 名单及 TCP/TLS；复核代码差异和只读结论，记录首次失败与定位。只改本轮进度、验收记录。保持默认超时、断言和命令覆盖。补验额外长会话与文件前先记录计划。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
