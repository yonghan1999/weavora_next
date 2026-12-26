# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `ce8d874`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E6 通过
- F [总体验收](evidence/F.md) · F1 通过，F2 测试补强进行中

## F2 · 区分接任后的释放触发源

只读审查发现 A1 的释放断言在手动调用退休回调之后，可能掩盖通知或超时失效。只修改 tests/rtc/path-ownership.spec.ts，先断言旧连接已被真实触发源关闭，再重放迟到回调。区分对端通知、确认帧和超时。用暂停时钟、隔离变异反例、check:tests、tsc、Prettier、Playwright 换线专项及差异检查确认。保持实现、原断言、时限与授权范围。其他 F 验收在本批后继续。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
