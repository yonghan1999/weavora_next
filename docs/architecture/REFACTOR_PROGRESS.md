# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `ba656a0`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E6 通过
- F [总体验收](evidence/F.md) · F1、F2 通过，F3 报告复核中

## F3 · 复核报告的工作树路径

仅针对 scripts/architecture-report.mjs。独立审查指出非 ASCII 文件名与工作树删除可能漏计或中断，先在隔离副本复现。若证实，修正 Git 文件枚举和历史读取，保留原指标及只读性质。node --check、Prettier、固定版本差分、中文路径与缺失文件对照、git diff --check 通过后进入完整浏览器回归。

仅 F2 测试与交接在 F1 候选之后变更。其余基线风险、真实跨网与真机待验范围不变。
