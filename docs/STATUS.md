# 织界 Lite 当前进度

## 本次交接 · 2026-12-17

- **当前阶段为 Alpha**。用户明确宣布发布正式版前，开发和验收无需兼容旧版本。正式版发布后，以该正式版为后续兼容基线。详见[协作规则](../AGENTS.md#版本兼容策略)。
- **当前工作为 1.3.0 交付候选**。IP 测试与临时文件清理已推送 main 至 `a73249c`，[GitHub Actions 第 26 次构建](https://github.com/yonghan1999/weavora_next/actions/runs/49971768063)通过。其后的托盘改动在本地，单独更新 Windows 客户端即可。房间上限仍为 12，默认入口 `wss://api.weavora.nullptr.work/ws`。未发布正式版。
- **关闭主窗口**。Windows 默认点 × 或按 Alt+F4 收起到托盘，保持房间、语音、共享和登录。单击图标或再次运行同一路径程序可恢复。托盘或设置里的「退出织界」才会走交接与退出流程。[使用说明](../README.md#收起窗口和退出织界)列出两个独立的托盘开关。
- **托盘验证**。Go 竞态检查、Windows 交叉编译和静态检查通过。Wine 下 14 项桌面单测通过，另测普通和最大化窗口收起恢复 12 轮，覆盖托盘图标丢失与任务栏回退。Playwright 的 account、desktop-locale、invite-link、languages、preferences、sharing 共 50 项通过，重点场景另复测 12 次。双端媒体测试使用模拟桌面桥和采集设备。上线前需在真实 Windows 以 `WEAVORA_DESKTOP_TEST=1` 运行 `go test -count=1 ./internal/desktop`，并实测 WebView2 后台长通话、游戏联机、通知区和资源管理器重启。
- **临时 IP 测试**。客户端和主站需同时更新到带开关的构建。按[宝塔部署步骤](../server/INSTALL.md#临时开启-ip-测试模式)配置指定的公网 IP 和端口、专用 Nginx 片段和[第三方 SMTP](../server/ACCOUNTS.md#开通邮箱登录)，客户端在「邮箱登录」单次勾选。测试账号、房间和好友单独保存，退出后重新验证。只用测试邮箱，主站重启后需重新登录。
- **IP 测试验证**。Rust 51 项、安装器与反代 64 项、打包后账号 12 项和恢复 4 项通过，另有 Go 竞态和内嵌页面检查。用本地模拟邮件服务验证两种加密发信方式。浏览器专项见 `tests/ip-test-mode.spec.ts` 和 `tests/ip-room-routing.spec.ts`，覆盖两人登录、加好友、申请入房、聊天、关闭与地址切换。回归时发现取消接收后临时文件可能被占用，已在 `23e6eec` 修复并复测。公网测试入口已验证预检和空请求响应，真实邮件投递待验。
- **手机热点和家宽**。基于 `c39fab7` 改进自动换向、迟到地址补发、Windows 临时 IPv6 辅助查找、网络恢复和备用线路释放。临时组队继续直连，只有已授权的固定房间可用服务器中转。已进房成员可让队友转发游戏、语音和消息。见[专项说明和双机记录](hotspot.md)。
- **账号**。新增[邮箱登录与设备管理](../server/ACCOUNTS.md)、[保存房间与好友关系](../server/ROOMS.md)。只有主站保存业务数据，普通节点负责连接发现。已检查验证码并发使用、主站重启、离线备份和恢复。临时收件箱仅限回环测试，外部邮件服务需要另行配置。登录凭证按主站隔离，仅在勾选后加密留在本机。
- **联机**。已接通持久房间、房主与管理员权限、主动离开原地交接、自动双向尝试、[最多两位队友帮忙](relay-routing.md)、[短期服务器中转](../server/TURN.md)和直连恢复。主站重启丢失当前设备授权，重新验证。登录房间成员可独立先进入，退出本次通话不删除房间。
- **客户端**。支持中英切换、顶栏离线组队指南、好友、临时私信、图片与撤回、本机历史开关、抑制电流和键鼠噪声、多文件排队、暂停与断线续传、独立窗口和全屏观看、可选系统音频。游戏地址和[联机测试](play-games.md)仍需双方授权，普通 ping 不能代表游戏通道。
- **已经验证**。[热点改动](hotspot.md)后带回环 coturn 的 332 项浏览器测试全部通过，含断网恢复和没有网络通知的后台重试等 31 项热点专项。另验 Windows 辅助查找与双浏览器 IPv6 回环数据交换。此前的 289 项回归及其他长时测试见[本版首轮记录](verification-1.3.0.md)。专项检查覆盖回环加密登录与发信、12 人满员与断线接任、36 分钟通话、超过 4 GiB 的完整传送、[普通信令一小时](../server/bench/README.md#130-交付候选)、双架构 Linux 包、Docker、Go 竞态与 Wine 下的 Windows 安装卸载。
- **上线前待验**。按[路线图](ROADMAP.md)验证主站域名与真实邮件投递，复核 Windows 构建、签名、Wintun、WebView2 和多屏。用手机热点和另一地家宽分别建房，复测真实运营商、游戏、直连恢复、耳麦和网吧听感。没有使用真实服务器、玩家数据或账号。

## 最重要的回归场景

曾出现 IPv4 单栈玩家建房、双栈玩家加入失败，交换房主就成功的情况。后续改动要让双方轮流建房，都走共同可用的 IPv4，不要求关掉 IPv6。双栈对双栈另测 IPv6 优先和 IPv4 回退。换向后原房主继续管理成员。

[1.1.0 验收记录](verification-1.1.0.md)覆盖 72 项浏览器回归、模拟 NAT 下的真实 WebRTC、本地 TLS 三端联调、Windows 安装卸载和一小时服务循环。实网复测按报告末尾的双机步骤执行。游戏通道用「测试联机」检查虚拟网卡 UDP 往返，再进入同一局游戏。当前隧道不转发 ICMP，普通 ping 无法判定联机结果。

## 从哪里查

| 要查的事 | 入口 |
| --- | --- |
| 版本变化与当时的设计理由 | [版本记录](../CHANGELOG.md) · [决策记录](DECISIONS.md) · [1.1.0 原计划](plan-1.1.0.md) |
| 构建、测试与交付 | [开发说明](../README.md#开发与验证) · [工作流](../.github/workflows/windows.yml) · [服务资源实测](../server/bench/README.md) |
| 默认配置、STUN 和邀请 | [默认值](../src/shared.tsx) · [候选过滤](../src/stun.ts) · [链接校验](../src/inviteLink.ts) · [Windows 转交](../internal/desktop/invite.go) |
| 主站与登录 | [主站账号](../server/src/account.rs) · [房间](../server/src/rooms.rs) · [交接](../server/src/rooms_session.rs) · [好友](../server/src/social.rs) · [登录](../src/account.ts) · [本机凭证](../src/loginVault.ts) |
| 玩家界面与房间 | [邮件登录](../src/AccountPanel.tsx) · [我的房间](../src/ClubLobby.tsx) · [房间管理](../src/ClubRooms.tsx) · [联机入口](../src/roomLease.ts) · [语言](../src/i18n.ts) |
| 节点目录与入房审批 | [客户端选路](../src/directory.ts) · [加密审批](../src/roomNumber.ts) · [目录服务](../server/src/registry.rs) · [房间号服务](../server/src/numbers.rs) · [节点管理](../server/REGISTRY.md) |
| 建房、换向与双栈回退 | [房间逻辑](../src/rtc.ts) · [连接选路](../src/rtcLink.ts) · [跨网测试](../tests/wan.spec.ts) |
| 信令与部署 | [安装器](../server/install.sh) · [部署指南](../server/INSTALL.md) · [Rust 服务指南](../server/README.md) · [监听入口](../server/src/main.rs) · [房间状态](../server/src/hub.rs) · [独立 Go 服务](../cmd/signald/README.md) |
| 房主交接和离线 | [无房主测试](../tests/hostless-signal.spec.ts) · [接任选择](../src/hostTransfer.ts) · [房间逻辑](../src/rtc.ts) · [手动及中转测试](../tests/host-transfer.spec.ts) · [信令重连](../tests/transfer-signal.spec.ts) · [桌面关闭](../internal/desktop/window_windows.go) |
| 队友自动中转 | [线路管理](../src/peerRelay.ts) · [选路](../src/relayPolicy.ts) · [转发](../src/relaySwitch.ts) · [端点加密](../src/relayCrypto.ts) · [语音](../src/relayVoice.ts) · [多人联调](../tests/peer-relay.spec.ts) |
| 文件传输和屏幕共享 | [文件协议](../src/fileTransfers.ts) · [写入磁盘](../src/fileStorage.ts) · [共享控制](../src/screenShare.ts) · [双端界面测试](../tests/sharing.spec.ts) · [测试范围](ROADMAP.md#alpha-开发中--文件传输与屏幕共享) |
| 语音与游戏 | [语音测试与实机步骤](voice-quality.md) · [音频处理](../src/audio.ts) · [游戏自测](../src/GameProbe.tsx) · [驱动验收](../internal/game/README.md) |

交接段只保留最新状态。需要追溯某次交接时运行 `git log -p -- docs/STATUS.md`。
