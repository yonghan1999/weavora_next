# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `34391db`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0、D1a、D1b 通过，D2a 进行中
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## D2a · 传输状态与方向

从 src/files/fileTransfers.ts 提取无副作用的方向与阶段决策到 fileControl.ts，任务、预算、磁盘、通道和动作仍归 FileTransfers。锁定 ready/resync 扣额顺序、活动和终态、反向、暂停、重连及完成条件，暂不动协助和报文。tests/files 增方向表和终态断言，配合 file-transfers 全集、双类型、语言、格式和差异通过后交接。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
