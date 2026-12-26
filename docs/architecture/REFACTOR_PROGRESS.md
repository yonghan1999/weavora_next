# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `38078e3`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1 通过，E2 进行中
- F 总体验收 · 待开始

## E2 · 可独立测试的 UDP 规则

internal/game/activity_windows.go 保持真实操作系统表和同会话进程校验。将 UDP 规则、纯解析与合成表测试移到通用文件，用第二个合成规则验证扩展。只改匹配边界和测试，不增真实游戏、权限、检测数据或消息。go test、-race、vet、gofmt 和 windows/amd64 跨编译检查后交接。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
