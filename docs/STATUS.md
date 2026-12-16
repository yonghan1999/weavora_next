# 织界 Lite 当前进度

## 本次交接 · 2026-12-16

- **代码基线**为 1.1.0 测试版，功能提交 `f3d5cdd`，验收补充 `f9db35d`。已完成 Windows 客户端和 Linux 信令服务构建。没有正式 Release 或官方公网服务上线的验收记录。
- **停在方案讨论**。拟议的 1.2.0 尚未开工。客户端可手填符合校验的公网 WSS 地址，但默认信令地址仍为空。尚未内置官方 IP、公共节点目录或九位房间号。
- **本次仅更新文档**。核对了历史提交和仓库内链接，未重新运行客户端或服务端测试。下方测试结果来自 1.1.0 验收报告。
- **下次继续讨论时**，先看[已确认的方向](DECISIONS.md)和[路线图](ROADMAP.md)。优先厘清固定 IP 如何安全提供 HTTPS/WSS，以及九位号码如何定位房间并完成授权。两项都影响客户端与服务端协议。
- **仍需外部条件**。两台不同网络的 Windows 电脑、真实声卡、Wintun 和实际游戏尚待联合验收。没有这些条件时保留待验收状态。

## 最重要的回归场景

曾出现 IPv4 单栈玩家建房、双栈玩家加入失败，交换房主就成功的情况。后续改动要让双方轮流建房，都走共同可用的 IPv4，不要求关掉 IPv6。双栈对双栈另测 IPv6 优先和 IPv4 回退。换向后原房主继续管理成员。

[1.1.0 验收记录](verification-1.1.0.md)覆盖 72 项浏览器回归、模拟 NAT 下的真实 WebRTC、本地 TLS 三端联调、Windows 安装卸载和一小时服务循环。实网复测按报告末尾的双机步骤执行。游戏通道用「测试联机」检查虚拟网卡 UDP 往返，再进入同一局游戏。当前隧道不转发 ICMP，普通 ping 无法判定联机结果。

## 从哪里查

| 要查的事 | 入口 |
| --- | --- |
| 版本变化与当时的设计理由 | [版本记录](../CHANGELOG.md) · [决策记录](DECISIONS.md) · [1.1.0 原计划](plan-1.1.0.md) |
| 构建、测试与交付 | [开发说明](../README.md#开发与验证) · [工作流](../.github/workflows/windows.yml) · [服务资源实测](../server/bench/README.md) |
| 默认配置、STUN 和邀请 | [默认值](../src/shared.tsx) · [候选过滤](../src/stun.ts) · [链接校验](../src/inviteLink.ts) · [Windows 转交](../internal/desktop/invite.go) |
| 建房、换向与双栈回退 | [房间逻辑](../src/rtc.ts) · [连接选路](../src/rtcLink.ts) · [跨网测试](../tests/wan.spec.ts) |
| 信令与部署 | [Rust 服务指南](../server/README.md) · [监听入口](../server/src/main.rs) · [房间状态](../server/src/hub.rs) · [Go 兼容服务](../cmd/signald/README.md) |
| 语音与游戏 | [音频处理](../src/audio.ts) · [游戏自测](../src/GameProbe.tsx) · [驱动验收](../internal/game/README.md) |

交接段只保留最新状态。需要追溯某次交接时运行 `git log -p -- docs/STATUS.md`。
