# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `ce56117`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D2b 通过，D3a 进行中
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## D3a · 房间的文件与共享接口

src/contract.ts 改依赖文件和共享数据与操作契约，src/files、src/media 各自保留原入口导出和资源所有权。只暴露调用方所需动作，保留传输、共享与 UI 行为，不改存储与消息。核对类型、语言、构建、file-control、sharing、screen-share、file-assist、架构报告和差异，验收无新增依赖环且 contract 不再反向引用实现。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
