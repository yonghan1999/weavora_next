# 织界 Lite 当前进度

## 本次交接 · 2026-12-20

- **临时组队互连与重进**。基于 `5fecef5` 和本地直连恢复改动，已完成访客间按需中转、正常离房确认和同设备异常重进恢复原席位。见[三端对照及复跑条件](guest-connectivity-check.md#修复后验证)。中心与客户端需一起更新，开启临时中转并重新建房。未部署。下一步在三台 Windows 上跨网复测原生退出、崩溃重进及 War3 对战。
- **本地验证**。Windows 语言、类型、构建、启用 `WEAVORA_BROWSER_TEST=1` 的 Go 全包测试和 84 项浏览器测试通过。WSL 的 Rust 62 项、格式、Clippy、打包后 amd64 信令、九位号及 8 项访客授权检查通过。真实 coturn 回环对账 32 项通过，收尾后复跑 5 项并加强三人重进场景后再跑 3 项通过。已校验本地未签名 Windows x64 便携包及 Linux 双架构包，位于 `.weavora-dev/mesh-1.3.0/`。

## 2026-12-19

- **从中转恢复直连**。基于 `5fecef5`，已实现后台首批地址快速交换、绑定当前中转的签名补发、脱敏 ICE 检查统计和双端对照。见[隔离对照与复跑条件](hotspot.md#中转恢复直连--2026-12-19)。同房客户端需一起更新并重新建房。直连恢复本身无需修改服务端，访客间中转需同步更新中心。
- **验证**。Windows 上 `npm run check:languages`、`npm run check:tests`、`npm run build`、启用 `WEAVORA_BROWSER_TEST=1` 的 `go test -count=1 ./...` 及 Playwright 的 `tests/{probe-ice,compare-traces,connection-trace,mesh-ice,rtc-candidates,path-switch,join-race,war3,game-adapters,game-delivery,rtc}.spec.ts` 共 47 项通过。WSL 同版 Rust 与真实 coturn 按 `tests/turn-cases.json` 对账 27 项均通过，补充签名和报错检查后重跑相关 5 项通过。已校验本地未签名 Windows x64 便携包。下一步用同版双机跨网对照入房即直连率、120 秒内恢复率、中转时长和换线时游戏、语音连续性。

- **1.3.0 Alpha**。正式版要求账号登录、仅官方多节点、隐藏技术线路和节点地址。现阶段保留联调入口。见[决策](DECISIONS.md#2026-12-19--正式版的账号节点和邀请)和[房间娱乐草案](room-activities.md)。娱乐功能尚未开发。
- **一键联机与 War3 自动搜房**。基于 `a18c158`。Windows 玩家点「开始连接」并确认系统授权后，后台按本机游戏活动和已联机队友自动查询。已移除成员页手动搜房。见[接入方法](game-adapters.md)、[玩家说明](play-games.md#冰封王座-127-自动搜房)和[决策](DECISIONS.md#2026-12-19--一次授权与按游戏适配)。对战仍走现有游戏通道。下一步用同补丁 1.27 的两台 Windows 电脑，跨网互换开服者，验证托盘、列表出现、加入、持续对战、散房和再建。未实测真实 War3 或双机 Wintun。
- **公网中心核验**。`5fecef5` 的 [Actions #38](https://github.com/yonghan1999/weavora_next/actions/runs/50480327941) 重跑后通过。核对 Linux 附件 SHA-256 后在宝塔执行 `bash install.sh update --bundle Weavora-signald-Linux.zip --yes`，确认已是 `1.3.0-8ffb02161a0ad39e`，未重启。公网 `18080` 的 `/healthz` 返回 204，`/v1/nodes` 返回 200，`/ws` 和 `/numbers` 握手通过。更新前后 IP 主入口 `80` 均返回 404，`weavora status` 主入口检查未通过。IP 联调保留 `:18080`，后续单独核对主入口反代。
- **本轮验证**。Windows `npm run check:languages`、`npm run check:tests`、`npm run build`、启用 `WEAVORA_BROWSER_TEST=1` 的 `go test -count=1 ./...`、`go vet ./...`、`go test -race -count=1 ./internal/game/...` 通过。Playwright 的 `tests/{game-adapters,war3,game-delivery,game-probe,desktop-locale,client}.spec.ts` 在 Windows 通过 27 项。加上 `languages.spec.ts` 后在 WSL 同版 Rust 测试中心通过 34 项。真实 Windows API 仅验本地回环 UDP 端点归属，WebRTC 测试使用模拟网卡和合成公告。已校验本机未签名的便携测试包、内嵌界面和 Wintun 签名。
- **邀请**。已整合至 `6334c89` 的网络改动。公网 IP 或非默认端口的分享改为可逆的应用内邀请码，确认时仍核对来源。全员须更新到同一构建，重新建房和复制邀请，主站无需改动。
- **整合后验证**。Windows 语言、类型、构建和 `go test -count=1 ./internal/game/...` 通过。WSL 同版 Rust 中心下 Playwright 的 `tests/{war3,game-probe,game-delivery,ip-test-mode,invite-link,directory,connection-trace,desktop-locale}.spec.ts` 共 40 项通过。未部署。
- **整合前验证**。基于 `d3bff90` 的账号、邀请和桌面等 94 项 Playwright 通过，补充扫码、超时、关闭后复测 20 项通过。隔离 Caddy 2.11.2 的 `server/check/https.mjs`、Windows 构建、Go 单测、vet、内嵌联机通过。已核对本机未签名 test4 隔离包的内嵌资源、内容、驱动签名和校验值。该包不含后续网络协议改动，不能与整合后的客户端混用。

## 2026-12-18

- **基础功能评估**。商业功能暂缓，见[优先级草案](ROADMAP.md#基础功能优先级草案)。基于 `d3bff90` 的[四人隔离实验](network-lab.md#四人同时组队)中，三人并发进房均在 0.4 秒内，单对受阻时全员连通约 6～9 秒。临时缩短等待仍有一轮约 6 秒，未改产品参数。建议先补并发回归并定位队友中转等待，再完善失败重试。Windows 上 `go test -count=1 ./internal/game/...` 和 Playwright 的 game-probe、connection-help、guest-signal 共 12 项通过。已校正游戏测试说明。跨网实机、真人通话和真实游戏待验。

- **直连恢复（基线 `697ce38`）**。[Actions #35](https://github.com/yonghan1999/weavora_next/actions/runs/50264464025) 在下载切回直连时超时。网络变化时只替换已发出、无可用候选且未收到有效应答的探测，保留 TURN 和探测限速。新增仅对端恢复的真实 coturn 回归，已加入 26 项 CI 清单。本机回环中旧版在释放探测的断言失败，修复后 `npm run test:turn -- tests/rtc-club.spec.ts -g "stranded direct|approved download" --repeat-each=2 --workers=1` 四次通过。待 CI 全量验证和公网双机复核。
- **CI 修复（基线 `4ac0da7`）**：Actions [第 15 步](https://github.com/yonghan1999/weavora_next/actions/runs/50255353587/job/155000415018) 失败，未取得逐项日志。本地复现并修正热点轮次采样和 TURN 切回直连时的共享中断；另修正断网测试快进合并定时器。改用请求当时的签名轮次核对中转，双方在新连接确认迁移后再回收旧通道，旧连接立即停发，最多保留 2.5 秒。
- **验证**：Windows 隔离 Rust 适配版和 Pion UDP TURN 对照 23/25 → 25/25，`node scripts/check-turn-cases.mjs` 对账通过，无重试或跳过；含观看端延迟 650 ms、旧连接回收和静音续看。断网用例修后连续 6 次通过，类型、语言及构建通过。仍需 GitHub Linux 原版 Rust + coturn 验证分配续期和完整流水线；本机替代环境不是该验收。

### 网络方案实施 · 2026-12-18

- **八人网络方案本地实施，未通过混载验收**。基线 `d3bff90`，1.3.0 Alpha。脱敏诊断、双栈候选、有限重试、游戏方向回执与去重、TURN/助手换线、语音与整机上行保护、可选文件互助已接入。全员用同一构建重新建房。未改中心授权，未部署。范围与复跑方法见[实施记录](network-implementation.md)。
- **结果**：回环互换房主 8/8 成功；七接收者互助源文件净载荷 7→4 份。类型、语言、构建、Go 含内嵌客户端及 vet、分批专项通过，不是全量。八浏览器 `node "docs/labs/paths.mjs" mesh recovery` 共享 7/7 起播，游戏 83,995/84,000，文件 0 B，继续观察 60 s 未恢复。其后修正抖动缓冲增长误判，仅定向复测通过，须复验混载。
- **下一步**：定位多路入站劣化与设备级暂停的关系，独立网关对照后验跨网八机、真人、Wintun 与隔离 Rust/coturn；未具备真机和真实中转验收条件。以下为历史基线。

### 方案审查基线 · 2026-12-18

- **实施前的网络方案评审**。核对 `main` 为 `d3bff90`（1.3.0 Alpha）。[八人房实施方案](network-stability-plan.md)和[隔离实验](network-review-lab.md)已整理。回环固定 A 单栈、B 双栈且只放行 B 的第二个 IPv4 入站映射，A 建房 8/8，B 建房 0/8；只在夹具限制辅助 PC 的 STUN 范围后 B 为 6/6。未归因到真实运营商。待确认后先固化互换房主矩阵、双端脱敏诊断和游戏方向计数，再对照双栈策略。未改正式代码、协议或生产。
- **本机复核**。`npm run check:tests`、`npm run check:languages`、`npm run build`、设 `WEAVORA_BROWSER_TEST=1` 后 `go test -count=1 ./...`、`go vet ./...` 通过。Playwright 网络专项 126 通过、19 跳过，缺隔离 Rust 主站或 coturn。另做映射重绑、单向弱网、SRTP 副本、Opus 离线解码及八浏览器短测：两次混载收齐 56 方向各 250 个模拟包，中间一次共享启动未完成。尚缺独立八机、长稳、跨网、真人听测及 Wintun。下列为同步前已有的交接，不是本轮新增验收。

### 上游已有记录 · 2026-12-18

- **双端备用端口与多人入房**。基于 49eca39，在线 IPv4 入房双方预备独立映射，无握手进展约 280 毫秒后反向尝试，保留首条线路。房主验证新人前仅提示各端准备本地端口，核对名单后并行连接，支持签名补发候选。更新全员客户端并重新建房，中心无需为此改版。隔离 NAT 首组端口阻断时 538–564 毫秒直连，四人暂扣一组协商不影响另一组，重复 5 次通过。WSL 隔离 coturn 全量 `node tests/with-coturn.mjs --workers=4 --reporter=list` 397 项通过（6.4 分钟）。按更新后的 CI 筛选条件单进程跑中转专项 23 项通过，TCP 专项 24 次通过。见[验收记录](ip-join-check.md)。
- **公网临时中转**。管理员保留原 3478 并部署独立 3479，重载后主站与副入口均支持访客中转。关闭 STUN 的同机双 Chromium 原先耗时 2215–2382 毫秒。缩短两端均无发现服务时的等待后，自动选择 UDP 1499 毫秒，仅 TCP 1365 毫秒，均验证了双向文字与模拟游戏包。另一次自动尝试遇到 TURN 486，未调整配额。已细分中转失败提示。待跨运营商实机互换房主、多人入房和真人通话验收。
- **本机打包**。Windows x64 未签名隔离测试包 test3，已核对内嵌资源、驱动签名和压缩包内容。语言、类型、构建、Go 测试与 vet 通过。含文件调速改动，测试包仅在本机保存。

### 本工作区旧基线 45869b8（1.2.3，非当前验收）

- **12 月 18 日 Windows x64 开发环境**。Node.js 24.20.0、Go 1.26.12、Chromium 160、NSIS 3.13。`npm run build`、`npm test -- --workers=2`（190 项）、设置 `WEAVORA_BROWSER_TEST=1` 后的 `go test -count=1 ./...`、`go vet ./...`、Go 信令回环协议与三端联调、`node scripts/package.mjs` 和产物校验均通过。与打包并行时 `TestEmbeddedClient` 等待模拟发言标记超时一次，单独复测 3 次及全量重跑通过。Rust 服务已交叉编译为 Linux amd64 和 arm64 的 musl 二进制，amd64 的 Clippy 和测试编译通过。本机无 WSL 发行版，Rust 测试和信令基准仍需在 Linux 运行；未安装客户端或驱动。

## 上次交接 · 2026-12-17

- **文件调速和网络研究**。基于 49eca39 的本地改动，收发端同步更新。直连参考写入确认耗时、房间队列和媒体统计自动让速，中转上限不变。[隔离实验](network-lab.md) 和 [选路研究](path-research.md) 已记录，未改游戏协议。WSL 隔离 coturn 全量 390 项通过，首次 IPv6 聊天超时单独 6 次和整套复跑通过。微调确认延迟退让后文件与共享专项 37 项通过。Windows 语言、类型、构建、内嵌客户端、Go 测试与 vet 通过。复测用 node scripts/test-large-transfer.mjs --sample，另加 --game。待双机跨运营商确认游戏、真人通话及长传，尤其窄上行排队与高速链路利用率。未部署或推送本轮改动。
- **CI 浏览器回归**。GitHub 上前三次成功运行该步骤耗时 13 分 46 秒至 14 分 1 秒。工作流改为按文件开 4 个 worker，本地默认不变。真实 coturn 专项保持单进程并补测两种房主的中转入房耗时。WSL 限 4 个逻辑核、使用本地 Rust 调试构建验证，Playwright 报告普通步骤 362 项通过、17 项跳过，耗时 6.2 分钟。逐项核对 17 项均在 22 项中转专项中通过。实际托管环境耗时见对应提交的 Actions 记录。
- **最终回归**。同版中心与客户端在隔离 coturn 下运行 `node tests/with-coturn.mjs --workers=4 --reporter=list`，379 项全部通过。TCP 专项 17 项通过。Windows 双浏览器 IPv6 回环 STUN 通过。交付的中心源码压缩包独立解压并离线运行 60 项单测通过。Windows 使用本机隔离测试包 test2，未签名。完整限制和后续实机步骤见[验收记录](ip-join-check.md)。
- **IP 模式联调**。基于 `c907562` 增加双端预热、反向直连与延迟候选补发、握手断线宽限和按需中转。调整短邀请、语音齿音和文件提示。另修正中心时钟回拨导致的旧名单误判，成员资料缺失时按需刷新。需要更新两端客户端和中心，数据库无需迁移。未部署。见[双向入房记录](ip-join-check.md)。
- **本轮验证**。本机隔离 Chromium、Rust 中心和 coturn 下，互换房主重复 32 次，直连 203–246 毫秒，阻断直连后 1621–1697 毫秒。修复后 IP 账号和同名成员好友流程各连续通过 10 次。前端构建、语言、测试类型、Go 单测、vet、内嵌联机、Rust 格式、Clippy、60 项单测和 24 项接口测试通过。仍待同版双机跨运营商复测、核实公网中转配置和语音试听。
- **本机开发环境**。基于 `c907562`，Windows 使用 Node.js 24.24.0、Go 1.26.12，WSL Ubuntu 24.04 使用 Rust stable 1.100.1。当前检出可在 PowerShell 运行 `& .\.weavora-dev\dev.ps1` 加载工具，脚本仅存本机，干净检出按 [README](../README.md#开发与验证) 准备。前端构建、语言和测试类型检查、Go 单测与 vet、Rust 格式与 Clippy、59 项单测、24 项接口检查通过。Chromium 通过 3 项桌面界面和 18 项账号测试。便携版占用 38261，本机开发构建用 Go overlay 切到 38262 并隔离 WebView2 目录与邀请管道，内嵌联机测试通过。仍需另验原生窗口和真实设备。
- **当前阶段为 Alpha**。用户明确宣布发布正式版前，开发和验收无需兼容旧版本。正式版发布后，以该正式版为后续兼容基线。详见[协作规则](../AGENTS.md#版本兼容策略)。
- **当前工作为 1.3.0 交付候选**。基于 `30834ff` 为匿名登录和临时组队加入[备用中转](../server/TURN.md)。通过 Rust 中心的自动邀请和九位号审批入房时，房主与加入者前两次直连失败才按需申请短期凭据，直连恢复后自动切回。需升级主站和双方客户端、配置独立 coturn 并开启 `WEAVORA_GUEST_TURN=1`。普通节点、手动交换和同一网络不签发临时凭据。未部署到公网主机。
- **热点测试**。[GitHub Actions 50052053738](https://github.com/yonghan1999/weavora_next/actions/runs/50052053738) 中两端已选中中转地址，首份 ICE 统计仍为 `in-progress`。改为在断言时限内等到一份完整的统计，同时核对连接成功、两端候选类型和实际中转协议。原失败用例在本机真实 coturn 上连续通过四次，测试类型检查通过。未更改客户端与服务端。
- **中转验证**。构建、语言、测试类型、Go 单测、Rust 格式、Clippy、59 项 Rust 单测、6 项[临时授权接口](../server/check/guest_turn.py)和 14 项账号检查通过。Playwright 在本机真实 coturn 上通过 UDP、TCP 中转和直连恢复验证，覆盖 WS 完整邀请、九位号、空候选、无中转和中转不可用。隔离测试使用模拟网络和回环转发。双架构 Linux 包通过校验与升级预演，Windows x64 交叉构建通过。未完成运营商跨网和 Windows 真机验收。
- **邮箱登录**。基于 `5d59712` 改为[邮箱密码登录](../src/Login.tsx)，旁边可选「匿名登录」。[主站](../server/src/account_password.rs)用 Argon2id 校验密码。注册和重设密码分别验证邮箱，旧账号从「忘记密码？」设置首个密码，保留玩家 ID、好友和房间。明文 IP 测试仅用独立测试验证码。尚未部署，升级前[停服备份](../server/ROOMS.md#主站备份和恢复)，同时更新主站和客户端，确认 SMTP 可用。
- **登录验证**。前端构建、语言和测试类型检查、Go 单测、Rust 格式和 Clippy、56 项 Rust 测试、14 项账号接口、4 项房间恢复和 64 项安装与反代测试通过。受管 Chromium 通过 39 项账号、语言、设置、IP、好友与房间专项，另验匿名登录和邀请打断保护。真实邮件、Windows WebView2 仍待验。云端浏览器无直连 ICE 候选，手动邀请和内嵌联机测试超时，外部协议和本地文件访问受限，完整联机与离线指南需在支持的环境复测。
- **关闭主窗口**。Windows 默认点 × 或按 Alt+F4 收起到托盘，保持房间、语音、共享和登录。单击图标或再次运行同一路径程序可恢复。托盘或设置里的「退出织界」才会走交接与退出流程。[使用说明](../README.md#收起窗口和退出织界)列出两个独立的托盘开关。
- **托盘验证**。Go 竞态检查、Windows 交叉编译和静态检查通过。Wine 下 14 项桌面单测通过，另测普通和最大化窗口收起恢复 12 轮，覆盖托盘图标丢失与任务栏回退。Playwright 的 account、desktop-locale、invite-link、languages、preferences、sharing 共 50 项通过，重点场景另复测 12 次。双端媒体测试使用模拟桌面桥和采集设备。上线前需在真实 Windows 以 `WEAVORA_DESKTOP_TEST=1` 运行 `go test -count=1 ./internal/desktop`，并实测 WebView2 后台长通话、游戏联机、通知区和资源管理器重启。
- **临时 IP 测试**。客户端和主站需同时更新到带开关的构建。按[宝塔部署步骤](../server/INSTALL.md#临时开启-ip-测试模式)配置指定的公网 IP 和端口、专用 Nginx 片段和[第三方 SMTP](../server/ACCOUNTS.md#开通邮箱登录)，客户端在登录页单次勾选。测试账号、房间和好友单独保存，退出后重新验证。只用测试邮箱，主站重启后需重新登录。
- **IP 测试验证**。Rust 51 项、安装器与反代 64 项、打包后账号 12 项和恢复 4 项通过，另有 Go 竞态和内嵌页面检查。用本地模拟邮件服务验证两种加密发信方式。浏览器专项见 `tests/ip-test-mode.spec.ts` 和 `tests/ip-room-routing.spec.ts`，覆盖两人登录、加好友、申请入房、聊天、关闭与地址切换。回归时发现取消接收后临时文件可能被占用，已在 `23e6eec` 修复并复测。公网测试入口已验证预检和空请求响应，真实邮件投递待验。
- **手机热点和家宽**。基于 `c39fab7` 改进自动换向、迟到地址补发、Windows 临时 IPv6 辅助查找、网络恢复和备用线路释放。固定房间使用账号授权，临时邀请可由主站另行开启中转。已进房成员可让队友转发游戏、语音和消息。见[专项说明和双机记录](hotspot.md)。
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
| 主站与登录 | [主站账号](../server/src/account.rs) · [房间](../server/src/rooms.rs) · [交接](../server/src/rooms_session.rs) · [好友](../server/src/social.rs) · [登录页](../src/Login.tsx) · [账号接口](../src/account.ts) · [本机凭证](../src/loginVault.ts) |
| 玩家界面与房间 | [邮件登录](../src/AccountPanel.tsx) · [我的房间](../src/ClubLobby.tsx) · [房间管理](../src/ClubRooms.tsx) · [联机入口](../src/roomLease.ts) · [语言](../src/i18n.ts) |
| 节点目录与入房审批 | [客户端选路](../src/directory.ts) · [加密审批](../src/roomNumber.ts) · [目录服务](../server/src/registry.rs) · [房间号服务](../server/src/numbers.rs) · [节点管理](../server/REGISTRY.md) |
| 建房、换向与双栈回退 | [房间逻辑](../src/rtc.ts) · [连接选路](../src/rtcLink.ts) · [跨网测试](../tests/wan.spec.ts) |
| 信令与部署 | [安装器](../server/install.sh) · [部署指南](../server/INSTALL.md) · [Rust 服务指南](../server/README.md) · [监听入口](../server/src/main.rs) · [房间状态](../server/src/hub.rs) · [独立 Go 服务](../cmd/signald/README.md) |
| 房主交接和离线 | [无房主测试](../tests/hostless-signal.spec.ts) · [接任选择](../src/hostTransfer.ts) · [房间逻辑](../src/rtc.ts) · [手动及中转测试](../tests/host-transfer.spec.ts) · [信令重连](../tests/transfer-signal.spec.ts) · [桌面关闭](../internal/desktop/window_windows.go) |
| 队友自动中转 | [线路管理](../src/peerRelay.ts) · [选路](../src/relayPolicy.ts) · [转发](../src/relaySwitch.ts) · [端点加密](../src/relayCrypto.ts) · [语音](../src/relayVoice.ts) · [多人联调](../tests/peer-relay.spec.ts) |
| 文件传输和屏幕共享 | [文件协议](../src/fileTransfers.ts) · [写入磁盘](../src/fileStorage.ts) · [共享控制](../src/screenShare.ts) · [双端界面测试](../tests/sharing.spec.ts) · [测试范围](ROADMAP.md#alpha-开发中--文件传输与屏幕共享) |
| 语音与游戏 | [语音测试与实机步骤](voice-quality.md) · [音频处理](../src/audio.ts) · [游戏自测](../src/GameProbe.tsx) · [驱动验收](../internal/game/README.md) |

交接段只保留最新状态。需要追溯某次交接时运行 `git log -p -- docs/STATUS.md`。
