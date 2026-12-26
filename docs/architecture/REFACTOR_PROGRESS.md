# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `74840aa`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1 通过，B2 进行中
- C 会话生命周期 · 待开始
- D 消息与业务 · 待开始
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## B2 · 换线事务与退休连接

在 src/rtc 聚合候选、切换计时与退休配对，保持 Room 对准入、房间和媒体资源的控制。校验旧/新实例、事务提交或排空、网络代次与设备，先迁游戏，再迁文件与共享，其后等待对应确认或超时。保留救援路径与 JoinRace、PathSwitch 算法。不变更协议或授权。用 tests/rtc/path-ownership、probe-ice、真实回环 TURN 迁移、类型及差异检查验收。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
