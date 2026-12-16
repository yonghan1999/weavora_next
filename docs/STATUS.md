# 织界 Lite 当前进度

## 本次交接 · 2026-12-16

- **当前阶段为 Alpha**。用户明确宣布发布正式版前，开发和验收无需兼容旧版本。正式版发布后，以该正式版为后续兼容基线。详见[协作规则](../AGENTS.md#版本兼容策略)。
- **1.2.2 Alpha** 默认中心为 `wss://api.weavora.nullptr.work/ws`。目录、注册和心跳使用同域名 HTTPS。新配置和「恢复默认中心」使用此值，已保存的 IP、域名和端口继续生效。测试地址由用户自行指定。WSS 不自动降级。
- **玩家界面**。大厅新增「语音设置」和「检测连接」。房间号、核对和手动交换按步骤展示，入房前提示实际开麦策略和未加密风险。联机协议与地址移入「连接详情」「检测详情」，自定义服务在「网络设置 → 高级网络设置」。只调整界面、引导和错误提示，保留原连接与授权流程。
- **交付**。菜单 10 免拉取镜像的 `982ea87` 已推送至 main，[构建 #20](https://github.com/yonghan1999/weavora_next/actions/runs/49728302285) 通过。默认域名与玩家界面改版沿用 1.2.2 Alpha，推送后按提交号查看 [GitHub Actions](https://github.com/yonghan1999/weavora_next/actions/workflows/windows.yml) 的 Windows 和 Linux 验收结果。未部署公网服务或修改现有主机。
- **本地验证**。界面改版后前端构建、101 项浏览器测试、Go 竞态及桌面端测试、Linux 双架构打包通过。已检查 760 × 520 与 960 × 640 窗口，未在 Windows 真机验收。此前默认域名变更已通过 55 项 Python 部署测试与安装预演。临时 CA 与回环 Caddy、Rust、Chromium 验证默认 HTTPS / WSS 建房、邀请与九位号，显式 WS IP 入口和跨入口加入也通过。详见[路线图](ROADMAP.md)。
- **公网待验收**。从当前环境访问新域名的 `/healthz` 时代理返回 503，尚未确认 DNS、证书、代理及公网握手。测试主机 `101.42.1.164:18080` 的健康检查返回 204，目录只公布省略端口的 WS 入口。测试九位号需让中心目录公布与客户端完全相同的地址。保留[菜单 10 的部署方式](../server/INSTALL.md)，未将测试端口设为默认值。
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
