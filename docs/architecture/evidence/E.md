# E · 跨端与长期边界

## E1 · 本地桥 38078e3

Go 入口已在独占锁保护下启动，授权前先安装读取协程，原子指针只发布成功得到的 Tunnel。写锁同时保护超时和普通消息。原有取消、探针和 watcher 的关闭次序保留。两个方向的帧循环分别命名，其余编排仍在 bridge，没有新协程或计时器。未触及本机鉴权、地址和包的独立检查。

新增本机 WebSocket + net.Pipe 测试，读端取消但模拟帮助进程迟到成功，拒绝晚到进度、不发 ready、管道关闭且只关闭一次，下一次手动请求能取得适配器。原实现 `03ad8fb` 上 `go test -race -count=1 -run 'TestBridge|TestRuntimeRouteConflict' ./internal/game` 通过。改后 `gofmt -l` 无输出，`go vet ./internal/game`、`go test -count=1 ./internal/game`、`go test -race -count=1 -v ./internal/game` 通过，17 个顶层项含 FuzzPacket 种子。未启动 Wintun 或 UAC。

## E2 · UDP 识别规则 f2455ab

Windows 仍独占表读取及同会话进程校验。纯匹配只接收表、规则和名字查询，先按可用行数界定无符号计数，再转 int。原 x64 行为与内置规则未变。原合成表测试体逐字迁移，本机只新增测试规则，验证第二规则、同端口不同进程、同进程不同端口、已命中不再查、实际规则表不被改变。真实窗口和套接字测试仍有 Windows 标签。

`gofmt -l`、`go vet ./internal/game`、`go test -count=1 ./internal/game`、`go test -race -count=1 -v ./internal/game` 通过，19 个顶层项。改前和改后均通过 `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 GOPROXY=off go test -c -o "$CHECK_DIR/game.test.exe" ./internal/game`，改后同配置 vet 通过。附加的 `GOOS=linux GOARCH=386 CGO_ENABLED=0 GOPROXY=off go test -run UDPActivity ./internal/game` 在当前内核 exec format error，无 i386 模拟器，拆开检查 -c 及 vet 通过。Linux 386 未运行，Windows 仅交叉编译。

## E3 · 新游戏规则 6512db5

已存在注册表注入和 PeerAdapter 生命周期，无需改通用引擎。新增测试在独立数组中注入主动规则，模拟本地识别、发现、单独开关、成员许可和 gameGeneration 变化，核实旧证据失效、当前成员独享探测、退出清理，内置注册表未变。

`npm run check:tests`、`node_modules/.bin/tsc --noEmit`、Prettier 与 `npm test -- tests/game/game-adapters.spec.ts tests/game/war3.spec.ts --workers=2 --forbid-only` 通过，16/16。流量与时钟模拟，无实际新增游戏。

## E4a · 租约原行为与数据库锁 57b8fb8

- 在改动主站前新增 `ordinary_and_activity_rooms_issue_the_same_exclusive_lease_and_follow_shapes`。内存 SQLite、可控毫秒时钟，普通房、语音与游戏活动逐个断言 open、claim、publish、release、follow 的完整键和值、60 秒租期、15 秒预留、指定设备独享一次租约、重复领取和错误设备处理。组合原有到期、登录撤销、并发与未发布用例。
- `cargo fmt --manifest-path server/Cargo.toml --check`、`cargo test --locked --manifest-path server/Cargo.toml`（81 通过，0 忽略）、`cargo clippy --locked --manifest-path server/Cargo.toml --all-targets -- -D warnings` 和差异检查均通过。
- 锁边界核实。account_http.rs 245–333 的邮件及哈希配额在通用请求许可前获取。spawn_blocking 内 begin 持锁，计算密码时已释放临时 guard，完成时重新加锁并校验，邮件投递 await 在锁外。account.rs 486–584 在同一事务完成房间操作，领取胜者由同一写事务和 SQL 条件约束。长查询仍可能串行阻塞，未量化高负载尾延迟，无依据改变并发模型。

### 单列的基线复现 · 意外到期后活动未主动接任

在 `git archive 0610ce4` 隔离副本中使用临时测试（不把缺陷固定为通过条件）。复跑时在 rooms_test.rs 的 database、room、authenticated 辅助函数下，像上面三种房型用例一样让 A 在偏移 0 创建并发布，取 B 的验证请求 b。分别在偏移 60_001 ms 用相同 b 对 B 先 `call(...,"get",b.clone(),60_001)` 再 `call(...,"follow",b,60_001)`，用 cargo test 运行此用例。普通房离线、无原主持和代次、无 devices。两种活动离线、仍有原主持和代次及 devices。三者直接 follow 均领取第 2 代。

基线 Chromium 探针另以 rooms/room-publication.spec.ts 的方式注入这两类 get 响应。令 RoomLease 处于已连接来宾、原主持脱离、第一代已到期，调用 refresh 并统计客户端请求。普通房有 1 次 follow，活动 0 次，均无 warning。服务端 hall.rs 139–148 与普通房 rooms.rs 查询条件不同，客户端 roomLease.ts 的 refreshOnce 只在主持或代次变化时进入 follow。按 server/ROOMS.md 的 20 秒恢复窗口预期，合格设备应有机会申请，当前可能错过。以上为分层复现，未做真机断网。后续可单独评估统一到期读语义与隐藏入口但仍在续租的区别。此次未改查询、触发、授权或协议。

## E4b · 统一租期与领取响应 20fcf67

session::LEASE 给 open、普通领取、续租和接任同一 60 秒来源，RESERVATION 和 RECOVERY 独立。Claim 的 Access 枚举隔开租约和邀请。follow 在账户、设备、登录、旧代次、接任名单和条件更新之后才构造最终响应，重复调用仍看到来宾入口。复核 hall.rs 与 rooms_session.rs 以 SELECT、INSERT、UPDATE、DELETE、CREATE 或 WITH 开头的 23 和 38 段 SQL 字符串，内容和次序不变。保留原作用域、锁和事务。

同 E4a 的 fmt、cargo test（81/81）、Clippy、差异检查通过。另跑 `cargo build --locked --manifest-path server/Cargo.toml` 和 `python3 -B server/check/rooms_recovery.py "$WEAVORA_SIGNAL_BIN"`，五项通过，含并发接任、登录隔离与合成备份恢复。回环 12 客户端 216 次混合请求，本次 p95 17.54 ms。仅为本次本机观察，不代表生产承载量。

## E5a · 主站与客户端对照 900ae3d

`npm run check:tests`、`node_modules/.bin/tsc --noEmit`、Prettier 和 `npm test -- tests/account/room-response.spec.ts --workers=1 --forbid-only` 通过，2/2。原校验器上验证 open 只接主持、claim 两种角色、follow 附加公钥和授权名单，覆盖越界数、缺身份、凭证方向错误与畸形成员。两个浏览器上下文通过现成回环夹具注册合成账号，对接 E4b 的真实 Rust 服务，经 AccountClient 发送 open、claim、proof、verify、renew、release 和两次 follow。第一次得到独享租约，第二次只见空入口。未传输真实信令或邮件。

## E5b · 客户端租约校验 e15ee55

RoomClaim 和守卫同处 accountResponse.ts，RoomLease 使用类型导入。open 仍要求主持，follow 仍检查主机公钥和绑定。类型、Prettier、差异、`node scripts/architecture-report.mjs worktree 0610ce4` 通过，157 文件，运行时与含类型环均 0。`npm test -- tests/account/room-response.spec.ts tests/rooms/room-publication.spec.ts tests/rooms/seat-recovery.spec.ts --workers=1 --forbid-only` 10/10，含真实本机主站及原登录恢复。

附加差分用 Node 载入 900ae3d 与本批的 accountResponse.ts，唯一导入 fileName 指向同一 .ts 绝对路径。取 hosting 为布尔、null、缺省、1 或字符串 false，epoch、expiresAt 各取缺省、null、字符串 1、−1、0、1、超安全整数，hostId、lease、invite 各取一个有效值、缺省、null、空串、1。逐个比 open、claim、follow（空名单和格式正确的公钥、不合法成员、无额外字段）共 183750 个结果一致，均接受 140 组。单独核实基线允许正确角色凭证以外的多余字段，publish、proof、verify、release 的空对象通过默认守卫。account.ts 仍先检查 JSON 对象和 HTTP 错误，这里没有证明非法授权。若要收紧接受范围需另行评估，未混入本次。

## E6 · 可重跑边界报告 ce8d874

`node --check scripts/architecture-report.mjs`、Prettier、差异检查通过。用同一份脚本执行 `node scripts/architecture-report.mjs 0610ce4`、`node scripts/architecture-report.mjs e15ee55 0610ce4` 和 `node scripts/architecture-report.mjs worktree 0610ce4`。基线和现版原字段与改前逐项相等，现版的工作树、提交及独立归档结果除 revision 外逐项相等。

- boundaries 分开列运行时、含类型的最短路径（每对起终点一条）。从游戏适配器、contract、fileContract 和 screenContract 出发，到 .tsx、src/ui 或 Room、Link、FileTransfers、ScreenShare 实现。基线运行时 0，含类型 6，均经 contract 触达文件、共享或 Link。现版二者均 0。peerTableWrites 按文件和字段列出直接调用，基线 rtc.ts 的 links 共 5 处，现版 peerLinks.ts 的 selected 仅 25、36 两处。Room.selected 为 ICE 统计，已排除。字段改名、别名写入、未解析的动态加载和第三方包仍需人工核对。
- 阳性对照在 e15ee55 的隔离源码副本中进行。用 Git 只读列表读取该副本，先证实无差别。给 fileContract 添加指向 rtcLink 的纯类型引用，在 game/adapters/adapter.ts 经新 probe.ts 到 ui/probe.tsx 并令两探针互引，在 rtc.ts 追加模拟的 this.links.clear()。断言检出两文件运行环、间接 UI 路径、仅含类型的 Link 路径和额外 clear，均通过。仓库未加入探针、阈值或 CI 阻断。
