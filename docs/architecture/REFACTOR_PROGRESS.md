# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `2342a4e`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3b 通过，D3c 进行中
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## D3c · 租约和游戏的房间能力

只改 src/rooms/roomLease.ts、contract.ts、platform.ts、game/adapters/coordinator.ts 类型。租约只接收主站成员、接任、发布等能力，游戏只读必要成员状态并收发和计数，保留授权、对象身份及多层代次。双类型、Oxc JS 逐字一致、房间发布接任和游戏专项、环与差异核验通过后交接。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
