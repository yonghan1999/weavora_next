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
- F [总体验收](evidence/F.md) · F4 已归因并保留 1 个失败，F5 验证通过，F6 待运行

## F6 · 长会话与完整传输

主执行者仅更新本进度和 F，独立审查复核 0610ce4 至 F5。先查差异，浏览器独占回环顺序运行 WEAVORA_TEST_SESSION_MINUTES=15 的 club-soak、WEAVORA_CHAT_LIMIT=1 的 5 MiB hall file，随后用 test-large-transfer.mjs 检查 8 MiB 和 128 MiB 两档有无游戏回送，以及大于 4 GiB 带游戏回送。验证原始会话和语音未换、租约续期、双向收发、暂停和恢复、逐帧偏移、落盘摘要与临时文件清理。使用临时目录和合成数据，原时限及断言不变。不修改产品或原场景。独立记录结果后再做最终完整套件与报告。F4 首轮 561/562，两版均复现隐藏 IPv6 额外轮次。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
