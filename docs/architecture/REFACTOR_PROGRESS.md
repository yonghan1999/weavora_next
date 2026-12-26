# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `03588ca`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0 已核对，D1a 进行中
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## D1a · RTC 读取与预算

src/rtc/rtc.ts 保留身份判定和异常处置，独立控制包读取器按 Link 管理长度、解析与欠额。保持保留通道清单与每包动态身份，暂不动分派、协议和中继。用 tests/rtc 的虚拟时钟预算、边界、准入及真实聊天突发专项，双类型和差异检查通过后交接。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
