# 织界 Lite · Weavora Lite

Windows 10/11 x64 的临时游戏房间。账号、数据库和自建服务都不是必需条件。推荐 2 至 4 人，人数上限可选 12 人。房主离开会解散房间。

## 使用

1. 运行安装程序，或完整解压便携包并运行 `WeavoraLite.exe`。如缺少 [Microsoft Edge WebView2 Evergreen](https://developer.microsoft.com/microsoft-edge/webview2/)，请先安装。客户端与安装程序未签名，请从可信来源获取并核对 SHA-256。无需关闭 Windows 安全防护。
2. 输入昵称。点击头像可设置本地图片，进入大厅后可在设置中修改。麦克风首次默认关闭。
3. **同一局域网**可在创建房间时勾选公开，建议设置密码。附近玩家可直接在大厅选择房间。公开后将向支持广播的私有 IPv4 网段发送房间名和邀请凭据，可能包含 VPN。仅在可信网络开启。发现使用 UDP 45773，直连协商使用临时 TCP 端口，Windows 可能询问网络权限。
4. **跨网**建议双方先点击大厅右上角的网络状态，选择「添加国内节点 → 检测公网 IP → 完成」，再创建或加入房间。已有自定义节点会保留。也可在高级网络设置中自行填写地址，最多 6 个。
5. **无需服务器的手动邀请**适用于同网或跨网。房主创建房间后点击「邀请队友 → 手动交换」，复制邀请发给一名队友。队友在大厅粘贴或扫码，按需输入房间密码，将应答发回。房主粘贴应答并确认。每名新成员都要单独生成一次邀请，10 分钟有效。彻底断线需重新交换。手动邀请包含网络候选地址，请仅通过可信渠道交换。
6. **一键直连**可选择可达的 IPv4 或 IPv6 地址并复制完整邀请。标注「内网」的地址只适用于同一局域网或互通的专网。未公开到局域网、未连接可用的公网信令服务时，默认先显示「手动交换」。使用可选的 [WSS 信令服务](cmd/signald/README.md) 时也可分享完整邀请。双方设置相同服务后可只发短码。自动协商模式可重连，邀请凭据每 6 小时更换一次。房主可主动撤销邀请，点击队友还可移出成员。信令离线不影响已连通的 P2P 会话。
7. 点击底栏麦克风开始发言。设置中可切换设备、回放测试、设置语音激活或按键说话。默认按键为 V。房间内可用 Ctrl+Shift+M 切换麦克风，Ctrl+Shift+D 切换耳机。点击成员可查看延迟、音频丢包和独立音量。Enter 发送文字，Shift+Enter 换行。
8. **游戏联机**需要双方点击开启，确认信任所有成员后同意系统授权。仅临时网卡助手请求管理员权限，使用随附的 WireGuard LLC 签名 Wintun 0.14.1。请勿单独移动 EXE 或替换驱动。可复制房主虚拟 IP，在游戏中用 IP 和游戏端口加入。详见 [游戏和驱动说明](internal/game/README.md)。

### 公网 IP 与 STUN

- 「设置 → 网络连接 → 检测公网 IP」会列出可复制的公网 IPv4 / IPv6、各节点耗时或失败原因。未配置 STUN 时，按钮仅临时检测国内节点。选择「添加国内节点」并保存后，客户端会在启动、网络恢复及联机时使用这些地址。仅本地直连模式会清空 STUN 和可选信令地址。
- 国内候选包括小米 `stun:stun.miwifi.com:3478`、芒果 TV `stun:stun.hitv.com:3478` 和哔哩哔哩 `stun:stun.chat.bilibili.com:3478`。[EasyTier 的公开配置](https://github.com/EasyTier/EasyTier/blob/01905ce1bb82722d67d58b0083342710faaadfa0/easytier-core/src/config/mod.rs#L25-L30)列出了这三个域名。[社区探测快照](https://github.com/pradt2/always-online-stun/blob/192dfd589d84882379f801e135cbda61ee019f8f/valid_hosts.txt)记录了小米和芒果 TV 的成功响应。国际候选为 Cloudflare 与 Google。上述地址均为可选项，不保证可用性，使用前请确认服务条款。
- 未获得公网映射时，可点「通过 ipify 查询网页出口 IP」。这会分别向 [ipify](https://www.ipify.org/) 的 IPv4、IPv6 接口发起 HTTPS 请求。单栈网络可能只返回一个地址。代理和 VPN 可能使网页出口与 WebRTC 使用的地址不同。所选查询服务会看到请求来源，客户端不保存检测结果。
- STUN 映射是一次 UDP 探测结果，与一键直连使用的 TCP 监听地址不同。请勿自行用查询到的地址替换邀请里的端口或地址。跨网时优先使用手动交换或 WSS 协商。严格 NAT、防火墙或运营商限制仍可能阻断连接，没有 TURN 兜底。

### 网络与隐私

- P2P 可能让其他成员知道你的公网 IP。邀请是持有即可使用的凭据，建议在独立渠道告知密码。自动生成的设备密钥可绑定同一连接身份，无法证明对方的现实身份。不要信任陌生人发送的邀请、连接地址或二维码。
- SDP 使用设备 ECDSA P-256 密钥签名，经信令交换时另用 AES-GCM 加密。音频走 DTLS-SRTP，文字、成员控制与游戏包走 WebRTC DataChannel。所有玩家间使用 Mesh 连接，房主负责入房授权和成员列表。聊天仅保留本次会话最近 500 条，不写入配置。
- 虚拟网卡仅配置随机的 `10.x.y.0/24` 房间网段，冲突时拒绝启动或停止。开启后其他联机成员可能访问本机防火墙允许的高端口服务。支持受限的 IPv4 TCP 和 UDP，无法保证所有游戏广播能被网卡接收。优先使用 IP 直连。离开后释放网卡。驱动包可能留在 Windows 驱动程序存储区。
- 本机 WebView2 在回环端口 38261 载入内嵌资源，同一时间运行一个客户端。安装与便携版共享当前用户的本地资料。卸载前请从托盘退出，随后在 Windows「已安装的应用」中卸载。卸载保留本地身份和偏好。如需彻底清除，请先退出所有实例，再自行清除 `%LOCALAPPDATA%\WeavoraLite\WebView2`。设备身份将无法恢复。

## 开发与验证

使用 Go 1.26、Node.js 24、npm。前端为 React、TypeScript 和 Vite。使用现有检出目录，先构建前端供 Go 嵌入。

```sh
npm ci
npm run build
go test ./...
npx playwright install chromium
npm test
npm run dev
```

- `npm run dev` 运行浏览器客户端，支持真实 WebRTC 手动交换和 WSS。原生窗口、系统快捷键、局域网发现与虚拟网卡需要 Windows 客户端。`node scripts/preview.mjs` 生成可独立打开的 HTML 预览。浏览器本地文件权限可能限制媒体或存储。
- `CHROMIUM` 可指定兼容的 Playwright 测试浏览器路径。端到端测试仅在本机连接，使用模拟音频设备。设置 `VOICE_TEST_MS=30000` 可延长四人语音测试。设置 `WEAVORA_BROWSER_TEST=1` 后运行 `go test -count=1 .` 可检查生产资源、桌面 HTTP 接口与内嵌信令，使用测试窗口命令处理器，不调用系统窗口和驱动。
- Windows 运行 `go run .` 开发桌面端。真实窗口测试需在交互式 Windows 桌面设置 `WEAVORA_DESKTOP_TEST=1` 并执行 `go test -count=1 -timeout 45s ./internal/desktop`。真实驱动测试另见游戏说明。打包后用 `scripts/measure.ps1` 测量可见窗口时间与包含 WebView2 子进程的资源占用。
- 安装 NSIS 3 后在仓库根目录运行 `node scripts/package.mjs`。脚本交叉构建 Windows x64 GUI，下载并校验 Wintun，生成安装包、便携包、Git 跟踪文件的源码包和校验清单。可设置 `WINTUN_ZIP` 为本地驱动归档。源码 ZIP 解压后没有 Git 元数据，重新打包时会跳过源码归档。
- GitHub Actions 的 Windows x64 工作流支持手动触发，推送到 main 时也会运行。先执行 Linux 测试，再在 Windows 进行编译、打包、静默安装与卸载检查。成功后从该次运行的 Artifacts 下载，不会自动发布 Release。

## 验收范围

自动化测试覆盖 Linux 本机多端连接、回环 UDP STUN 及 Windows 构建和静默安装卸载。Windows 窗口交互、真实声卡、跨地区 NAT、Wintun 权限与清理、游戏兼容性、冷启动和资源目标仍需在目标系统上确认。请在两台不同网络的 Windows 电脑上依次验证邀请、双向文字和语音、长时间通话、断网恢复、实际进入同一局游戏和退出后路由清理。
