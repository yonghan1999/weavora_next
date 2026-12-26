# 织界 Lite 本地治理进度

[本次范围与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`，本地分支 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 最近代码为基线，尚未复验。初始无用户改动。首个提交仅新增范围、快照和 STATUS 链接，原分支保留。暂无授权变更或待决项。
- 阶段索引：A 进行中，B 连接、C 会话、D 消息和业务、E 跨端、F 验收待开始。

## 当前批 A0 · 基线复核

核对现有 src、internal、server/src 及 tests 的状态写入、同改、依赖和故障保护。Room、React 会话、文件传输、Go 桥及 Rust 租约仍由原实现持有。不改业务与测试。下一步运行原始类型、构建、Go、Rust 和相关浏览器用例，分清基线及环境问题，记录统计口径和结果。完成条件是留有可复现基线与风险表。安全回退点为原始基线。
