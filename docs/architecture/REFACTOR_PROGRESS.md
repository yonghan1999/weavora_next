# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `82df60f`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C3 通过，C4 进行中
- D 消息与业务 · 待开始
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## C4 · 游戏连接与授权取消

src/session/gameSession.ts 持有唯一桌面桥，src/main.tsx 保留用户入口、当前通话判断与显示。关闭前摘除实例，按通话和桥实例隔离旧回调，不改 Windows 行为、90 秒超时、包格式或适配器。以 tests/game、ui/link-status、desktop-locale 做取消、迟到、失败与重开验证，双类型、语言、格式和差异均过后交接。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
