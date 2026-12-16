# 织界 Lite 当前进度

## 本次交接 · 2026-12-16

- **当前阶段为 Alpha**。用户明确宣布发布正式版前，开发和验收无需兼容旧版本。正式版发布后，以该正式版为后续兼容基线。详见[协作规则](../AGENTS.md#版本兼容策略)。
- **当前版本为 1.2.3 Alpha**。本次包含语音优化及共享画质修复，沿用 `66e797d` 已通过 [main 构建 #22](https://github.com/yonghan1999/weavora_next/actions/runs/49787712571) 的队友中转、房主交接、文件和屏幕共享。Windows 客户端与 Linux 信令服务同步版本号，信令协议不变。全员使用同一构建。未部署公网服务或发布正式版。
- **语音**。局域网和跨网直连均使用 48 kHz 单声道，默认极致 256 kbit/s，其他可选档位和弱网保护保持不变。只有经队友中转的语音使用 56 kbit/s。均衡档根据底噪保留人声低频，自动音量改为本机平滑补偿轻声，减少开口时的过度放大。两档均进一步降低短促键鼠声。原声模式暂停降噪和自动增益，保留回声消除偏好。见[直连音质对照](voice-quality.md#直连人声保真度)。
- **文件与屏幕**。通过已接纳的直连传输，不经过信令服务器和队友中转。文件取消单文件和累计接收的容量上限，改用 64 位偏移和分块写盘。接收时选择保存位置，没有系统选择器时暂存到浏览器专用空间并手动保存。受磁盘和运行时配额约束。画面可在开始前或共享中切换四档，默认 720p 15 帧，最高 1080p 30 帧。需明确选人、系统选窗和主动观看，无系统声音。选中成员断连后权限失效，房主交接不影响保留的直连。文件协议和视频协商已改变，全员更换本次构建，重新邀请。
- **房主交接**。房主正常离开时按双向直连覆盖人数、加入顺序选择接任者。保留其他成员已有的语音、聊天和游戏地址，继承密码、容量与移除记录。邀请和号码由新房主重新发布，手动方式保持手动。意外掉线无人接任时保留房间，继续使用队友间的直连和中转。重连超时或只剩自己都不会自动退房。暂停邀请、审批与移除，不自行选举。无可用通路时队友无法互通。
- **队友中转**。每位房内成员自动参与，优先直连，选取一名共同直连队友转发。端点加密，游戏双方分别授权。最多 4 对，发送预算 512 KiB/s。见[决策记录](DECISIONS.md)。
- **本地验收**。`npm run build`、`npm test -- --workers=3`（190 项）、`WEAVORA_BROWSER_TEST=1 go test -race -count=1 ./...`、Windows 桌面测试交叉编译与 `go vet`、本机回环 `server/check/https.mjs` 和 `client.mjs` 均通过。语音专项 28 项通过。另加强三人房间直连与中转同时发声时的编码断言，独立复测 3 次通过。先前偶发的中转听音与文件清理超时本轮未复现。Windows 安装卸载、真实声卡、局域网双机和公网听感待验收。
- **麦克风异常测试**。[构建 #23](https://github.com/yonghan1999/weavora_next/actions/runs/49842022210) 的一次失败来自模拟事件名。实际触发音频处理器异常时，Chromium 158 向 `onprocessorerror` 传入 `error`，160 传入 `processorerror`。用例改为直接调用节点已注册的回调，保留中断提示、系统增益和音轨恢复检查。Chromium 160 的 12 项麦克风测试通过，158 的两项恢复用例连续三轮通过。
- **大文件抽查**。本机两个 Chromium 上下文选择 1080p 30 帧并反向传输 160 MiB 随机文件，约 188 秒，独立 SHA-256 比对一致。另在持久化配置中使用稀疏文件和预置位置，验证跨越 4 GiB 的 19 个真实 WebRTC 分块读写，文件头未改动。无痕临时空间触发配额错误时正确报错。尚未实传完整的 4 GiB 以上文件，未做 Windows 真机或跨公网验收。
- **讨论稿**。新增[无房主房间设计](room-continuity.md)和[交互演练](room-continuity.html)。首要目标为无人管理时已入房成员找回彼此。后续可评估预授权临时接待。演练是规则模拟，已检查 6 个场景、48 组步骤与授权组合。重连与临时接待草案暂停，尚未实施。
- **下一步**。按[路线图](ROADMAP.md)在多台 Windows 上验收 Alt+F4、托盘退出、WebView2 窗口选择器、画面与下载、语音、Wintun、真实游戏和多地网络。更换局域网邀请服务主机后，如需重连请向接任者重新索取邀请。
- **公网**。默认中心 `wss://api.weavora.nullptr.work/ws` 尚待核对 DNS、证书与外网握手。已有测试中心目录已公布含 18080 端口的副入口，用户在客户端自行设置。九位号需与目录的完整地址一致。未改动远程主机。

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
| 房主交接和离线 | [无房主测试](../tests/hostless-signal.spec.ts) · [接任选择](../src/hostTransfer.ts) · [房间逻辑](../src/rtc.ts) · [手动及中转测试](../tests/host-transfer.spec.ts) · [信令重连](../tests/transfer-signal.spec.ts) · [桌面关闭](../internal/desktop/window_windows.go) |
| 队友自动中转 | [线路管理](../src/peerRelay.ts) · [选路](../src/relayPolicy.ts) · [转发](../src/relaySwitch.ts) · [端点加密](../src/relayCrypto.ts) · [语音](../src/relayVoice.ts) · [多人联调](../tests/peer-relay.spec.ts) |
| 文件传输和屏幕共享 | [文件协议](../src/fileTransfers.ts) · [写入磁盘](../src/fileStorage.ts) · [共享控制](../src/screenShare.ts) · [双端界面测试](../tests/sharing.spec.ts) · [测试范围](ROADMAP.md#alpha-开发中--文件传输与屏幕共享) |
| 语音与游戏 | [语音测试与实机步骤](voice-quality.md) · [音频处理](../src/audio.ts) · [游戏自测](../src/GameProbe.tsx) · [驱动验收](../internal/game/README.md) |

交接段只保留最新状态。需要追溯某次交接时运行 `git log -p -- docs/STATUS.md`。
