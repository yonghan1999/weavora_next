# 织界 Lite 当前进度

## 本次交接 · 2026-12-16

- **当前阶段为 Alpha**。用户明确宣布发布正式版前，开发和验收无需兼容旧版本。正式版发布后，以该正式版为后续兼容基线。详见[协作规则](../AGENTS.md#版本兼容策略)。
- **1.2.2 Alpha** 现支持公网 IP 和域名的 WS、WSS 入口。默认中心暂用 `ws://101.42.1.164/ws`。已有宿主 Nginx 可按[菜单 10](../server/INSTALL.md)部署 Docker 回环后端，手工加入对应站点片段。WSS 不自动降级。HTTP / WS 存在窃听与篡改风险，双方需独立核对校验码。
- **交付**。1.2.2 的 `84c13e5` 已推送至 main，[构建 #19](https://github.com/yonghan1999/weavora_next/actions/runs/49719131771) 通过，含 97 项浏览器测试、桌面接口和 Windows 安装卸载。该次附件的菜单 10 会为初始化拉取镜像。后续本地修复保留 1.2.2 服务程序，允许[离线重试](../server/INSTALL.md#镜像拉取超时后重试)。尚未推送该修复。
- **本地验证**。Python 3.12 和 3.13 各通过 54 项部署测试。用 #19 的 AMD64 服务程序在隔离目录重现失败后的安装记录，运行修复版模块，Docker 信令后端健康检查通过。另通过宿主 Nginx 双入口、无 Nginx 的离线容器、原有 Docker + Caddy 回归，见[验证命令](../server/README.md#从源码构建与验证)。
- **未验证与下一步**。修复后的脚本待 CI 和实际主机验证。未部署公网、签发证书或完成真实跨网双机验证。正式版前按计划将官方入口改为域名及 HTTPS / WSS。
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
| 信令与部署 | [安装器](../server/install.sh) · [部署指南](../server/INSTALL.md) · [Rust 服务指南](../server/README.md) · [监听入口](../server/src/main.rs) · [房间状态](../server/src/hub.rs) · [独立 Go 服务](../cmd/signald/README.md) |
| 语音与游戏 | [音频处理](../src/audio.ts) · [游戏自测](../src/GameProbe.tsx) · [驱动验收](../internal/game/README.md) |

交接段只保留最新状态。需要追溯某次交接时运行 `git log -p -- docs/STATUS.md`。
