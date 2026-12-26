# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `219cbff`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1、C2 通过，C3 进行中
- D 消息与业务 · 待开始
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## C3 · 建立通话与租约回调

在 src/session/startCall.ts 编排 Voice、Room 和租约回调，src/main.tsx 只选入口并处理界面。CallLifecycle 继续持有当前会话。保留静音、主站固定地址、本地发现、普通房邀请和回滚顺序，不改 UI、授权和协议。在 tests/rooms 以真实页面注入移除及旧回调，配合保存房、普通房与媒体专项，用双类型、语言、格式、差异检查及专项通过作为完成条件。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
