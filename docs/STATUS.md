# 织界 Lite 当前进度

## 本次交接 · 2026-12-16

- **当前阶段为 Alpha**。用户明确宣布发布正式版前，开发和验收无需兼容旧版本。正式版发布后，以该正式版为后续兼容基线。详见[协作规则](../AGENTS.md#版本兼容策略)。
- **当前开发**为 1.2.0 之后的未发布改动。已移除旧配置迁移、裸短码和跨版本协商。双方使用同一次构建，重建房间并重新分享邀请。只保存过地址、未选模式的自建服务需重新配置，保存的空 STUN 列表表示关闭。详见[本次决策](DECISIONS.md#2026-12-16--清理旧-alpha-设置和联机协议)。
- **最近的 CI 构建**为 1.2.0，功能提交 `4926895`。已实现公共信令目录、节点注册审核和九位房间号。[该次构建](https://github.com/yonghan1999/weavora_next/actions/runs/49698992277)通过了 84 项浏览器测试、10 项 Rust 单测和 Windows 安装卸载检查。
- **本地验证**。前端构建、91 项浏览器回归、Go 竞态及桌面接口测试、10 项 Rust 单测、信令协议和本地 CA 多端联调通过。浏览器回归用本次编译的 Rust 服务运行 `WEAVORA_SIGNAL_BIN="$PWD/server/target/debug/weavora-signald" npm test -- --workers=2`。Windows x64 已交叉编译，本次未在 Windows 安装或真机跨网测试。
- **验证边界**。上次 CI 验收见[1.2.0 报告](verification-1.2.0.md)。内置 IP 不代表服务已上线。没有在公网服务器部署、申请正式证书或发布正式 Release。
- **下一步**。由服务器管理者按[固定 IP 部署指南](../server/README.md#固定-ip-部署中心)准备服务、可信 IP 证书和续期验证。再按[路线图](ROADMAP.md)做不同网络的 Windows 双机验收。缺少目标主机或授权时，只做隔离测试。
- **已知限制**。中心离线时不能发号或通过号码加入。手动邀请仍可用，信令服务不承担流量中继。审批发放的邀请可重复使用，房主可撤销。第三方运营者申请需管理员核实控制权后批准。

## 最重要的回归场景

曾出现 IPv4 单栈玩家建房、双栈玩家加入失败，交换房主就成功的情况。后续改动要让双方轮流建房，都走共同可用的 IPv4，不要求关掉 IPv6。双栈对双栈另测 IPv6 优先和 IPv4 回退。换向后原房主继续管理成员。

[1.1.0 验收记录](verification-1.1.0.md)覆盖 72 项浏览器回归、模拟 NAT 下的真实 WebRTC、本地 TLS 三端联调、Windows 安装卸载和一小时服务循环。实网复测按报告末尾的双机步骤执行。游戏通道用「测试联机」检查虚拟网卡 UDP 往返，再进入同一局游戏。当前隧道不转发 ICMP，普通 ping 无法判定联机结果。

## 从哪里查

| 要查的事 | 入口 |
| --- | --- |
| 版本变化与当时的设计理由 | [版本记录](../CHANGELOG.md) · [决策记录](DECISIONS.md) · [1.1.0 原计划](plan-1.1.0.md) |
| 构建、测试与交付 | [开发说明](../README.md#开发与验证) · [工作流](../.github/workflows/windows.yml) · [服务资源实测](../server/bench/README.md) |
| 默认配置、STUN 和邀请 | [默认值](../src/shared.tsx) · [候选过滤](../src/stun.ts) · [链接校验](../src/inviteLink.ts) · [Windows 转交](../internal/desktop/invite.go) |
| 节点目录与入房审批 | [客户端选路](../src/directory.ts) · [加密审批](../src/roomNumber.ts) · [目录服务](../server/src/registry.rs) · [房间号服务](../server/src/numbers.rs) · [节点管理](../server/REGISTRY.md) |
| 建房、换向与双栈回退 | [房间逻辑](../src/rtc.ts) · [连接选路](../src/rtcLink.ts) · [跨网测试](../tests/wan.spec.ts) |
| 信令与部署 | [Rust 服务指南](../server/README.md) · [监听入口](../server/src/main.rs) · [房间状态](../server/src/hub.rs) · [独立 Go 服务](../cmd/signald/README.md) |
| 语音与游戏 | [音频处理](../src/audio.ts) · [游戏自测](../src/GameProbe.tsx) · [驱动验收](../internal/game/README.md) |

交接段只保留最新状态。需要追溯某次交接时运行 `git log -p -- docs/STATUS.md`。
