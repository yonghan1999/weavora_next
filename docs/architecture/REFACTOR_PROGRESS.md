# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `f54371c`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B 连接所有权 · 待开始
- C 会话生命周期 · 待开始
- D 消息与业务 · 待开始
- E 跨端与边界 · 待开始
- F 总体验收 · 待开始

## B1 · 当前连接登记与释放

先以 src/rtc 的独立持有者收拢主表登记、按实例释放，对 Room 暴露只读视图。只调整直接注入连接的测试布置并加防误删测试，不改变 Get/迭代、Link、JoinRace、PathSwitch、准入或各代次。保留 dial 空位和 mesh 严格原引用差异。下一步类型、RTC 准入、迁移、并行网状连接、探测及媒体专项、git diff --check，验证后再整理迁移事务。

基线风险与未验范围见 [A](evidence/A.md)。所有测试限本机，Windows 与跨网未验。
