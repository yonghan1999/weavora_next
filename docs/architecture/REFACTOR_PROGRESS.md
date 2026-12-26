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
- F [总体验收](evidence/F.md) · F4 基线失败已记录，F5–F6 通过，F7 待复验

## F7 · 最终候选独立验证

主执行者只改 F 和进度。398fef0 是最终测试候选，产品最后提交 e15ee55。先看总差异并核对原分支，用 npm ls、Prettier、gofmt、node --test、Rust fmt/test/Clippy/build 和独立 git archive 的语言、类型、构建、Go test/vet/race、Windows x64 交叉编译重新验证。随后独占浏览器，以同版服务和 coturn、1 worker、--forbid-only 全量覆盖 F5 新断言，WEAVORA_TEST_SESSION_MINUTES=32 额外覆盖活跃临时登录跨过初始 30 分钟空闲期限。保持原测试及原有计时策略，全量记录每次结果。复核报告、风险、现场清单和回退步骤后结束。

首轮 2ea3193 完整套件 561/562，移动主持隐藏 IPv6 的额外尝试在基线也复现。已做独立计时对照，保留失败。F6 15 分钟、5 MiB 大厅、五组文件专项（含完整跨 4 GiB）均通过。见 [F](evidence/F.md)。6 项脚本选配环境、Linux 386 执行、Windows 真机和真实跨网尚缺。
