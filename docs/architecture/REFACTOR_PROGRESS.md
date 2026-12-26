# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `398fef0`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E6 通过
- F [总体验收](evidence/F.md) · F7 归档 563/563，首次 IPv6 失败另记，待最终交接

## F8 · 本地报告和恢复核验

仅由主执行者维护 docs/STATUS.md 交接段、本进度与 evidence/F.md。汇总固定基线、最终实现和测试版本、指标、原有风险、人工验收与按提交回退清单，复核 Git 历史、引用和暂存内容。确认最终交接只有文档，原分支不动，再于仓库外生成包含两个本地分支的 Git bundle，在临时空目录检查恢复。禁止实际回退、合并、推送或部署。

F4 首轮 561/562，隐藏 IPv6 额外轮次在原始基线和候选均复现。F5–F7 通过。仍缺真实 Windows、跨网、Linux 386 运行和 6 个选配脚本检查。详见 [F](evidence/F.md)。
