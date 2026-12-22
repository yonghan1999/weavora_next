# 织界 Lite 路线图

当前开发版本为 0.6.0 Alpha6。后续验收使用同版客户端和服务端，已完成的旧版互通测试仅作历史记录。当前进展见[交接记录](STATUS.md)，方案取舍见[决策记录](DECISIONS.md)。

## 本轮重点与正式版边界

- [x] **[Alpha6 第一阶段本地开发](releases/alpha6-phase1.md)**。按人展示联机准备、授权和恢复，补齐搜房与测试建议。修复《冰封王座》因连续广播一直推迟补查、游戏通道单独中断、重复连接、过期授权和满房重进。见[游戏适配](../tests/game/game-adapters.spec.ts)、[换网](../tests/network/network-handover.spec.ts)、[席位恢复](../tests/rooms/seat-recovery.spec.ts)和[成员状态](../tests/ui/link-status.spec.ts)。
- [ ] **Alpha6 现场验收**。按[专项记录表](releases/alpha6-phase1.md#现场记录表)分开验证 Windows 原生授权、托盘和网卡清理、同局域网对照、跨网双机对战与三人交接。先定位空列表发生在发出查询、收到公告、游戏显示还是加入环节，再决定是否需要增加本地交付能力。

- [x] **[Alpha5 组队与入房](releases/alpha5.md)**。双输注册密码、8 位 ID、三种有效邀请直接入队、最近私聊、语音房内主动开启和关闭联机、换网刷新和延迟重试。见[玩家流程](../tests/ui/player-review.spec.ts)、[切网](../tests/network/network-refresh.spec.ts)和[冷却时序](../tests/network/probe-ice.spec.ts)。测试站已升级。
- [ ] **Windows 双机与真实加速器**。分别在开加速器前后进房，互换开房者，记录是否需要手动检测、通话是否保持和游戏是否能搜房。与未开加速器组对照，见 [Alpha5 现场检查](releases/alpha5.md#现场检查)。

- [ ] **[文字大厅与语音容量评估](features/squad-capacity.md)**。已测本机 80 人文字响应，待验证目标机与既有业务共存，语音转发单独试验。功能评审同时给出参与者、传输方式、资源预算、隐私变化、过载行为和验收方法。

- [x] **[小队文字大厅首轮](features/squad-alpha.md)**。同版客户端与主站，见 [双账号测试](../tests/rooms/squads.spec.ts) 与 [权限测试](../server/src/rooms_test.rs)。
- [x] **[大厅和在线私信的表情、图片、文件](features/squad-alpha.md#大厅和私信附件验收)**。同版双端回环、5 MiB 边界与隔离 HTTPS 已验证。
- [x] **[玩家体验建议](features/player-review.md#建议与验收方法)**。邀请预览、文件提醒和保存、活动归属与交接、成员卡、活动筛选及未读均已完成。Alpha5 以有效邀请确认后直接入队替代重复审批。见[原六轮复验](features/player-review.md#逐轮复验)和[当前回归](../tests/ui/player-review.spec.ts)。
- [ ] **[小队体验后续](features/squad-experience.md)**。补齐持续招募、游戏版本与席位、按授权展示参与者动态、切换失败恢复、全局未读与消息留存策略。真机验证浏览其他小队时原房间通话和游戏继续。

- [ ] **双机验收《冰封王座》1.27 [自动搜房](play-games.md#冰封王座-127-自动搜房)**。同版 Windows 两机先做真实局域网对照，再跨网络互换开服者，验证提前连接、游戏先开、退托盘、换人建房、列表出现、加入、持续对战和散房消失。复测多网卡、直连与中转。若公告交付或对战受限，按[游戏适配接口](features/game-adapters.md)单独验证本地公告或连接代理的必要性。
- [x] **玩家界面与开发工具分开**。普通页面隐藏站点和诊断，保留必要的游戏地址和操作建议。已验证误触保护、预填编辑、切换确认和重启。见[入口测试](../tests/account/ip-test-mode.spec.ts)与[界面对照](network/ip-production-parity.md)。

- [x] **邮箱准入提前到 Alpha**。取消匿名登录及会话过期回退，邀请登录后继续，Alpha4 的 IP 测试与域名主站共用密码登录、注册、重设和保持登录流程，账号库独立。见[登录回归](../tests/account/account.spec.ts)、[房间授权验证](../server/check/guest_turn.py)和[双版本对照验收](network/ip-production-parity.md)。
- [x] **小队房间和装扮内测**。[语音大厅与聊天](../tests/rooms/room-channels.spec.ts)、[本机音效](../tests/media/sound-themes.spec.ts)、[公告、主题与兑换](../server/src/rooms_test.rs)。
- [ ] **生产验收与商业试验**。按[内测方案](releases/commercial-alpha.md)验证跨网开局、邮件、可用率、容量成本和装扮意愿。收款、退款、客服与合规尚未完成。
- [ ] **仅官方多节点**。由后台配置和下线节点，取消公众注册、第三方目录、用户自选主站和自填节点，核对 STUN、TURN 及网络检测的外部依赖。验收单节点、三个及以上官方节点、下线后新房改选、已有房间重连和跨节点邀请。测试配置与正式分发包隔离。
- [ ] **简化连接与邀请**。公开邀请只给九位号或官方域名和随机凭据，主站负责定位房间。复制、二维码、好友私信、网页和协议唤起均不得携带具体节点地址。连接详情、失败提示、共享和指南改用连接质量及恢复建议，隐藏线路术语。保留必要的网络权限和带宽提示。游戏确需手填的虚拟地址单独处理。
- [ ] **房间娱乐**。先验证[约局、选图、分队与准备](features/room-activities.md)，再根据使用反馈决定后续互动。娱乐功能尚未排入开发。

## 基础功能优先级草案

首轮目标是朋友能从邀请进入同一局游戏，开麦玩完，遇到问题知道如何恢复。以下顺序供下一轮开发和验收使用，同步验证自愿兑换的小队主题。

1. **缩短进房后等待队友的时间。** [四人隔离实验](network/network-lab.md#四人同时组队)中，三名加入者均在 0.4 秒内进房，但一对需要队友中转时，全员连通要 6～9 秒。先把并发入房做成可重复的回归，分别计时入房、六对连通和十二个方向的游戏包与测试音送达。比较提前交换线路信息与现有策略，覆盖直连正常、直连迟到、一对受阻、转发人离开和直连恢复。目标是缩短受阻时的等待，同时保持正常直连、避免反复换线或额外申请服务器中转。
2. **让失败后有明确下一步。** 保存房间连接超时后保留失败阶段和重试入口，临时邀请按原流程换新邀请。复现未收到应答、中转不可用和配额耗尽，只有实际收到对应错误且其他线路都失败才给出具体原因。手动复制的诊断仅含版本、阶段、耗时、线路类别和已知错误码。区分直连语音丢包、队友中转统计和本轮游戏测试结果，避免把入房或语音正常当成游戏可用。
3. **用真实的一局游戏验收。** 可与前两项并行建立当前版本的双机基线。两地 Windows 家宽与热点互换房主，双方各测 10 个 UDP 包，再用同一款游戏实际加入、边玩边开麦。短暂断网后分别记录房间、语音、游戏能否恢复及是否需要手动重进。退出检查网卡和路由清理。双机稳定后扩到三至五人，再叠加耳麦切换、传文件、共享屏幕和托盘运行。按[双机记录](network/hotspot.md#上线前的双机记录)区分隔离结果和实网表现。

### 临时组队

- [x] 同房访客自动申请中转，优先直连和队友转发。已验证取消待处理申请、限流、直连恢复和三人六向收发。见[隔离验证](network/guest-connectivity-check.md#修复后验证)。
- [x] 主动离房等待确认，同设备异常重进恢复席位和游戏地址。已覆盖满房、旧连接迟到、同名不同设备、同设备多个窗口和通知积压。见[浏览器回归](../tests/rtc/rtc.spec.ts)和[跨网模拟](../tests/network/hotspot.spec.ts)。
- [ ] 三台 Windows 跨网复测临时组队，覆盖原生退出、进程异常结束、重进后 War3 搜房和持续对战。

## 1.3.0 · 已在隔离环境完成

- [x] [邮箱登录、设备管理和账号注销](../server/ACCOUNTS.md)。本机模拟邮箱覆盖 TLS 与 STARTTLS、验证码并发、过期与重试，普通节点不提供账号功能。见[服务测试](../server/check/accounts.py)和[客户端联调](../tests/account/account.spec.ts)。
- [x] [主站保存房间](../server/ROOMS.md)、入房申请和撤回、管理员权限、成员管理、正常交接、异常中断接任与备份恢复。见[房间界面](../tests/rooms/saved-rooms.spec.ts)、[主站恢复](../server/check/rooms_recovery.py)、[联机和满员回归](../tests/rtc/rtc-club.spec.ts)。
- [x] 好友、临时私信、房间文字、图片与本机记录开关。见[好友](../tests/account/friends.spec.ts)和[消息测试](../tests/chat/chat.spec.ts)。
- [x] 简体中文与英语、暗色与亮色、常用操作与小窗口。见[语言测试](../tests/ui/languages.spec.ts)、[联机反馈](../tests/game/game-probe.spec.ts)和[客户端内置及离线组队指南](../QuickStart.html)。
- [x] [队友选路与负载](network/relay-routing.md)、[短期服务器中转](../server/TURN.md)、转回直连。实际浏览器回环验证 UDP、TCP 和 TLS，已验证传文件和看共享时切回直连。
- [x] [临时组队备用中转](../server/TURN.md)。登录后的自动邀请和九位号审批在两次直连失败后按需申请短期凭据，恢复后释放中转。见[自动邀请实测](../tests/network/hotspot.spec.ts)和[主站授权检查](../server/check/guest_turn.py)。
- [x] [模拟手机热点与家宽](network/hotspot.md)轮流建房。检查只有一侧能提供地址、运营商更换端口、首次查找失败、IPv6 迟到和受限网络下的中转与直连恢复。
- [x] [大于 4 GiB 的完整传输](features/native-sharing.md#本机完整大文件传输)、暂停和校验。独立窗口和全屏的浏览器交互见[界面回归](../tests/files/sharing.spec.ts)，Windows 版本待验。
- [x] [语音对照与资源释放](features/voice-quality.md)，覆盖工频和键鼠叠加、多人语音、文件与共享并发。输入为本地测试音源。

本机证据、复测命令和未验范围见[本版验收记录](releases/verification-1.3.0.md)。准备正式上线时先完成下列验收。

## 网络稳定性 · 开发与验收中

范围见[一期容量决定](DECISIONS.md)和[八人房实施方案](network/network-stability-plan.md)，实施前对照见[隔离实验](network/network-review-lab.md)，开发进度与复测见[实施记录](network/network-implementation.md)。以下按验收条件勾选，开发不等于允许生产测试。

- [ ] D1/D2/G1：回环角色矩阵和脱敏报告已接入，补同版跨网 ABBA、双端对齐、真实 Wintun 分层计数。
- [ ] C1/C2/P1：隔离 Rust/coturn 逐项核验 25 个必测 ID、分配与回收、实际计费出口、提前准备对照及跨承载故障矩阵。
- [ ] V1/V2/Q1：复测多路语音压力下的文件恢复，比较独立网关与同进程网关；独立八机跑 28 对 56 方向混载、故障注入、游戏及时率、真人听测与长稳。不默认双发。
- [ ] F1：限量配对互助已接入，补真机全房字节、撤销、磁盘和性能对照。同源媒体仅离线模型，独立评审授权与成本，12 人仅压力实验。

## 下一步 · 公网部署与双机验收

- [ ] 在授权主机部署 `api.weavora.nullptr.work`。配置 DNS、证书与自动续期，按[宿主 Nginx 部署指南](../server/INSTALL.md)核对 HTTPS 目录的官方入口。外网验证 WSS 建房、九位号审批、HTTPS 邀请，确认原有站点和容器重启后仍可用。
- [ ] 配置[发信邮箱](../server/ACCOUNTS.md)，在不同邮箱提供商实收验证，覆盖登录、更换邮箱、退出丢失设备和注销。隔离演练主站备份与恢复，并验证普通信令节点无账号接口和业务库。
- [ ] 按[部署说明](../server/TURN.md)配置独立中转，跨网验证直连失败后先找队友、必要时使用服务器，再恢复直连。核对临时凭据、带宽与流量费用。
- [ ] 运行本次完整 GitHub Actions，核对 Windows 驱动签名、安装、首次运行、升级、卸载与协议打开。[中文和英文验收清单](features/native-sharing.md)另覆盖系统窗口、显示器缩放和系统声音。
- [ ] 两地 Windows 电脑用 IPv4 单栈和双栈轮流建房。检查浏览器冷启动、已启动时转交、自动换向和实际连接协议。
- [ ] [手机热点与另一地家宽双机实测](network/hotspot.md)。包括不同移动运营商、临时组队与已启用备用中转的固定房间、热点断开重连、真实 WebView2 的临时 IPv6 地址及开关效果。
- [ ] 两端启用 Wintun，记录 10 次 UDP 探测的回包和丢包，进入同一局游戏，退出后检查网卡与路由清理。
- [ ] 按[双机试听步骤](features/voice-quality.md#双机试听)实测 Windows 耳麦、外放和按键说话。比较中文报点、键鼠与网吧背景声、抢话和共享屏幕时的清晰度、回声和断续。
- [ ] 三到五台 Windows 跨网实测。让两位已进房的玩家不能直接互通，验证普通成员中转、游戏自测、WebView2 语音、离房换线和直连恢复。多对同时联机时记录带宽和延迟，校准自动选路阈值。

按[双机验收步骤](releases/verification-1.1.0.md)记录版本、网络类型、环境和结果。不要将本地 CA 联调或模拟 NAT 计为公网实测。

## Alpha 开发中 · 语音质量

- [x] [直连人声保真度](features/voice-quality.md#直连人声保真度)。比较开口音量、持续轻声、混入敲击声时的频谱，检查直连和中转共存时的编码参数。Windows 真机与局域网听感仍需按双机步骤验收。

- [x] [音质设置与保存](../tests/ui/client.spec.ts)、[原声与私密试麦](../tests/media/mic-processing.spec.ts)、[直连最高 256 kbit/s、多人自动分配及弱网回退](../tests/media/voice-bitrate.spec.ts)。见[档位测试](features/voice-quality.md#可选音质和原声模式)。
- [x] 测量轻声字头和句尾、键鼠和风扇噪声、多人叠加峰值。见[对照数据](features/voice-quality.md)和[离线回归](../tests/media/noise.spec.ts)。
- [x] 验证试麦过载、降噪切换、模型故障、授权延迟和私密试听。见[采集测试](../tests/media/mic-processing.spec.ts)和[多人通话](../tests/media/voice.spec.ts)。
- [x] 直连弱网从 128 kbit/s 快速回退，验证 56 kbit/s 中转在四对双向通话和模拟游戏并发时的[带宽预算](../tests/relay/relay-switch.spec.ts)。见[码率实测](features/voice-quality.md#提高语音码率)。
- [x] 验证[直连码率与优先级](../tests/media/voice-bitrate.spec.ts)以及[中转乱序、单帧丢失与停顿](../tests/relay/relay-voice.spec.ts)。丢包反馈和到包时序为模拟数据。

## Alpha 开发中 · 文件传输与屏幕共享

- [x] 移除文件大小限制，验证 64 位文件偏移、分块写盘、接收确认、校验、拒绝、传输取消、写入失败和临时文件清理。见[文件协议测试](../tests/files/file-transfers.spec.ts)和[双端界面测试](../tests/files/sharing.spec.ts)。
- [x] 四档画质和共享中切换，最高 1080p 30 帧。多人观看、未选中和迟到成员隔离、取消选择、系统停止、离房和房主交接。见[共享测试](../tests/media/screen-share.spec.ts)和[内嵌客户端测试](../scripts/test-embedded.mjs)。
- [x] 模拟 IPv4 单栈与双栈、IPv6 优先和 IPv4 回退，验证选定连接上的共享、反向传文件、语音和游戏数据。见[模拟跨网测试](../tests/network/wan.spec.ts)。
- [ ] 在两地 Windows 客户端验收 WebView2 选窗、四档切换、系统停止、最小化与托盘、下载位置和保存取消。游戏联机时同时传输完整的 4 GiB 以上文件与观看 1080p 画面，测量延迟、帧率、丢包、CPU 和内存。

## Alpha 开发中 · 无房主保留房间和自动交接

- [x] 房主突然掉线、信令同时离线、重连超时、仅剩一人和原房主短暂断线恢复。验证聊天、语音接收、游戏数据及身份约束。见[信令中断测试](../tests/rooms/hostless-signal.spec.ts)、[多人测试](../tests/rooms/host-transfer.spec.ts)和[房间界面测试](../tests/ui/client.spec.ts)。
- [x] 无房主时保留中转，直连中断后通过其他队友恢复，重新直连后释放中转。校验主动离开与过期名单。见[多人测试](../tests/rooms/host-transfer.spec.ts)。
- [ ] 用三至四台跨网 Windows 设备强制结束房主进程和断网，实测 WebView2 语音、游戏自测、原有中转与切换行为。
- [x] 手动房间与中转场景下的连续交接，涵盖密码、移除记录、原有语音、聊天与游戏地址。见[多人交接测试](../tests/rooms/host-transfer.spec.ts)和[接任选择测试](../tests/rooms/transfer-policy.spec.ts)。
- [x] 原房主离开后重新发布邀请、撤销旧凭据，新成员加入，原有成员断线重连。见[共享信令与模拟跨网测试](../tests/rooms/transfer-signal.spec.ts)和[本机 TLS 九位号联调](../server/check/https.mjs)。
- [x] 浏览器验证离开提示、接任后可邀请、标题栏和模拟系统关闭先等待交接。见[界面测试](../tests/ui/client.spec.ts)和[邀请测试](../tests/invites/invite-link.spec.ts)。
- [ ] 在 Windows 真机分别通过标题栏、Alt+F4 和托盘退出。用多地网络验证直连及中转时的角色变化、Wintun 游戏地址、房间号续发和原房主重新加入。原生回调见[桌面测试](../internal/desktop/shell_windows_test.go)。

## Alpha 开发中 · 队友自动中转

- [x] 三至五人房的直连失败、普通成员代转、转发人离房、持续变慢、恢复直连与多对玩家自动分担。见[独立浏览器联机测试](../tests/relay/peer-relay.spec.ts)。用真实 WebRTC，仅对目标成员间的候选和测试延迟做模拟。
- [x] 按延迟、丢包和负载选路，允许一至两位队友帮忙，限制并发对数和转发带宽。见[选路](../tests/relay/relay-policy.spec.ts)与[转发](../tests/relay/relay-switch.spec.ts)。
- [x] 两端签名协商、加密、防重放和乱序语音。见[密钥测试](../tests/relay/relay-crypto.spec.ts)与[语音测试](../tests/relay/relay-voice.spec.ts)。

## 1.2.2 · 已在隔离环境完成

- [x] 玩家视角的大厅、入房与故障提示。覆盖最小窗口、麦克风状态、手动邀请和房间号切换、未加密风险、展开诊断与游戏联机测试。见[大厅](../tests/ui/client.spec.ts)、[邀请](../tests/network/directory.spec.ts)、[网络设置](../tests/network/network-settings.spec.ts)与[游戏自测](../tests/game/game-probe.spec.ts)。
- [x] 官方中心的客户端、安装器和注册默认值统一为 `api.weavora.nullptr.work`。验证初始 HTTPS / WSS、用户手动选择 IP、重启保留与恢复默认。见[本地联调](../server/check/https.mjs)、[偏好测试](../tests/network/directory.spec.ts)和[部署测试](../server/check/test_install.py)。
- [x] 公网 IP、域名和 WS、WSS 四种组合。内嵌客户端可读取对应目录，WSS 拒绝自动降级。见[桌面回归](../scripts/test-embedded.mjs)和[目录测试](../tests/network/directory.spec.ts)。
- [x] 同一进程的两个官方入口共享目录与号码。WS 完整邀请、WSS 邀请页、号码核对和跨入口入房见[本地联调](../server/check/https.mjs)。只使用回环服务和临时 CA。
- [x] Docker 与宿主 Nginx 配合，原站首页保留，管理接口仅在 HTTPS 片段代理。见[真实代理和容器测试](../server/check/nginx_install.py)与[安装事务测试](../server/check/test_install.py)。

## 1.2.1 · 已在隔离环境完成

- [x] 一键部署可选 Docker Compose。用真实[容器联调](../server/check/docker_install.py)验证两种角色、回环代理、审核持久化、更新重建和卸载保留命名卷。IP 与域名的 Caddy 配置通过了离线校验。
- [x] 双架构服务打包与预演、包来源与摘要检查、两种安装角色、注册、更新失败恢复、回滚和保留数据卸载。见[打包与预演](../.github/workflows/windows.yml)、[下载校验](../server/check/test_bundle.py)和[安装事务测试](../server/check/test_install.py)。系统管理命令使用模拟。
- [x] 回环 HTTP 与 TLS 探测、IP 证书无 SNI 访问、本地 Caddy 轮换和重载失败处理。见[探测测试](../server/check/test_health.py)和[证书测试](../server/check/test_tls.py)。证书签发参数由真实 Certbot 解析，未向公网 CA 申请。

## 1.2.0 · 已在隔离环境完成

以下结果对应 `4926895`。之后的 Alpha 构建已移除旧设置迁移和跨版本邀请，当前要求见[交接记录](STATUS.md)。

- [x] 官方单节点和无 Docker 部署样例。全新客户端建房，IPv4 与双栈队友加入，旧用户的自建服务、关闭选项和本地模式保留。见[服务联调](../server/check/https.mjs)和[偏好测试](../tests/network/directory.spec.ts)。
- [x] 注册、审核、心跳、离线与撤销。未批准或失效节点不在公共目录。见[注册测试](../server/check/registry.mjs)和[号码测试](../server/check/numbers.mjs)。
- [x] 房主选定节点，成员本次跟随，保留个人设置。中心掉线不打断已建立的直连。见[多端联调](../server/check/https.mjs)。
- [x] 九位号审批、六位校验、密码与授权、撤销和限流。保留链接、二维码、完整 WSS 邀请和 WV1。见[审批加密测试](../tests/invites/room-number-crypto.spec.ts)和[服务实现及单测](../server/src/numbers.rs)。
- [x] 多架构构建、协议兼容、双栈回退和资源复测。见[1.2.0 验收记录](releases/verification-1.2.0.md)。

## 后续候选，未排期

- [ ] 临时组队的分区恢复和九位号保留仍待评估。[原草案](features/room-continuity.md)和[四人离线演练](features/room-continuity.html)保留作历史参考。保存房间的接任和重连已由主站授权。
- 根据实际带宽、失败率和费用评估独立部署 STUN、增设中转节点和多地域覆盖。
- 根据双机验收结果决定语音调优、游戏广播兼容、ICMP 和可选端口映射的优先级。保持默认不改路由器设置。
