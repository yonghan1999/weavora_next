# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `b5a4ef5`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3c 通过，D3d 进行中
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## D3d · 页面调用权限

核对 src/contract.ts 和 UI 里仍接收完整 RoomEngine 的调用。按聊天、房间、邀请、游戏状态、好友文件与诊断的实际用途限定类型，保留所有事件绑定和引用身份。仅类型，不改界面、流程、规则或框架。双类型、Oxc 对比、语言、房间/邀请/游戏/诊断专项、依赖与差异核对通过后转 E。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
