# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `f030c93`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D2a 通过，D2b 进行中
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## D2b · 传输入口及协助授权

按消息来源分离 src/files/fileTransfers.ts 的普通命令、offer、协助组与协助任务分派，fileControl.ts 限长和 ID，fileAssist.ts 按现有检查从 unknown 缩窄。保持授权、签名、方向、两类预算、接收窗口、写入/回收和终态，协议、存储不变。tests/files 全集、node scripts/test-large-transfer.mjs --smoke、双类型、语言、格式、差异通过后交接。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
