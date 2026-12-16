# 织界 Lite 当前进度

## 本次交接 · 2026-12-16

- **当前阶段为 Alpha**。用户明确宣布发布正式版前，开发和验收无需兼容旧版本。正式版发布后，以该正式版为后续兼容基线。详见[协作规则](../AGENTS.md#版本兼容策略)。
- **1.2.1 Alpha** 新增[Linux 一键安装与管理](../server/INSTALL.md)。默认中心 `101.42.1.164`。双架构附件内置脚本。菜单 1、2 直接安装，9 选择 Docker Compose，普通节点单独选择注册。更新失败会尝试恢复，卸载保留审核数据与证书。双方请使用同一次构建，重建房间并重新分享邀请。
- **1.2.1 已推送到 main**，包含直接安装 `c2d3a6b` 和 Docker 部署 `a02914a`。首轮[构建 #17](https://github.com/yonghan1999/weavora_next/actions/runs/49709530638)因测试 CA 缺少密钥用途声明失败。已补齐测试证书扩展，正式 TLS 校验保持不变。最新构建和下载见 [main 分支 Actions](https://github.com/yonghan1999/weavora_next/actions/workflows/windows.yml?query=branch%3Amain)。未发布正式 Release。
- **本地验证**。前端构建、91 项浏览器回归、Go 竞态和桌面接口、Rust 单测与 Clippy、双架构 Linux 打包和安装预演、信令协议与本地 CA 多端联调通过。Windows x64 已交叉编译并核对安装包、便携包和源码包。42 项部署测试在 Python 3.12 和 3.13 下通过，另有本机 Docker 中心和节点启动、重建与保留数据卷实测，见[路线图](ROADMAP.md)，运行 `python3 -B -m unittest discover -s server/check -p 'test_*.py'`。可选的真实 Caddy 和 Certbot 参数测试见[服务说明](../server/README.md#从源码构建与验证)。
- **验证边界与下一步**。部署事务中的 apt 和 systemd 操作用模拟替代，未在公网主机部署或签发正式证书。Docker 使用本机回环 HTTP 测试，注册心跳使用模拟响应。在获授权的专用主机上验收安装与续期，再按[路线图](ROADMAP.md)做不同网络的 Windows 双机验收。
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
