# 织界 Lite 本地架构治理报告

2026-12-26 · 0.6.0 Alpha6 · [进度与恢复入口](../REFACTOR_PROGRESS.md) · [授权范围与环境](../REFACTOR_SCOPE.md)

**本地 A–F 阶段已完成，Windows 真机与真实跨网待验收。** 最终归档的 563 个浏览器用例全部通过，无跳过或重试。首轮 561/562，移动端主持且隐藏 IPv6 时多出一次连接尝试。原始基线和候选都独立复现过，仍按既有时序风险跟踪。未修改该断言、等待策略或产品行为来消除失败。

- 基线与原分支 `work` 为 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，首个文档检查点 `043b9db`。独立本地分支 `refactor/local-architecture-0610ce4`。
- 最后产品代码 `e15ee55b1b1098868af1043dcc25d2d804773d8f`，最终含测试及报告工具的验证提交 `398fef0550f2b2cda4777f76cf2ed123335e72bb`。完整复验记录 `c74f4f9`。候选之后只有文档，归档中的最终交接 SHA 可用 `git rev-parse HEAD` 核对。
- 本次没有新增项目依赖、改变 CI、修改版本、调整数据库或协议、操作生产系统、推送、发布、部署或合回原分支。仓库外的临时诊断探针和日志不参与产品构建。主要证据、复现条件和命令均在仓库内。

## 变更和验收摘要

| 阶段 | 主要变化 | 实际证据 |
| --- | --- | --- |
| [A 基线](A.md) | 在原实现上补齐迟到关闭、换线、交接、授权和文件续传保护 | 原 64 项专项通过，新增 7 项先在原产品代码上通过 |
| [B 连接](B.md) | Room 保留入口。PeerLinks 拥有当前表，DirectUpgrades 按新旧实例与 meshEpoch 决定升级、取消和释放 | 当前表写入点 5 → 2。游戏先迁移，文件和共享随后迁移，旧回调隔离 |
| [C 会话](C.md) | React 中的退出、入房、启动与手动游戏桥分到 CallLifecycle、startCall、GameSession | 常规退出停麦与游戏，保留必要交接通道。重复退出、换账号、晚到结果均有验证 |
| [D 消息和业务](D.md) | 先列来源和权限矩阵，再分离链路解析、动作分派、文件方向及状态、界面和适配器所需接口 | 运行时环保持 0，含类型的 14 文件环消除。明确主站租约、网络换线和游戏代次各自归属 |
| [E 跨端](E.md) | 分开 Go 帧循环与 UDP 匹配、Rust 领取结果与租期来源、TS 租约响应校验 | Go 竞态通过，新增合成游戏规则未改通用引擎，SQL 与锁边界保留，183750 个响应差分结果一致 |
| F 验收 | 只读审查后补强换线断言和 Git 路径扫描。原始问题和本轮发现分开处理 | Rust 81/81，Go 竞态 49/49，TURN 32/32，TCP、TLS 各 1/1。32 分钟活跃会话及超过 4 GiB 的下载校验通过 |

另有 6 项 Python 选配集成检查因环境缺失跳过。Linux 386 仅通过编译和 vet，当前内核不支持执行。入口 gzip 增加 2.26 kB，Vite 大块警告仍在。

[数值前后对照](#边界复算) · [首轮失败与复现](#单例复现诊断与归因) · [最终浏览器套件](#最终浏览器套件) · [现场清单和风险](#现场验收与待定事项) · [分阶段提交及回退方案](#仅供选择的回退方案)

## 验收环境

基线与工具版本见[范围](../REFACTOR_SCOPE.md)。候选有变化时按下文标明验证覆盖。除特别说明外均为本机回环、内存库或隔离夹具。沿用已安装的锁文件依赖和现有工具，Cargo 离线。CHECK_DIR 指仓库外新建的临时目录，输出独立保存，避免覆盖已有构建或测试目录。

## F1 · 候选 ce8d874

- `git diff --check 0610ce4..HEAD` 通过，候选之后仅交接。对照包管理、工作流、版本及项目约定均未修改。只读审查已启动。Rust 在工作树用 E4a 的 fmt、test、Clippy 及 `cargo build --locked --manifest-path server/Cargo.toml` 通过，81 项通过，失败、忽略均 0。主站产物用作 WEAVORA_SIGNAL_BIN。`npm test -- --list --forbid-only` 发现 78 文件、561 项，尚未据此计通过。
- 在 `git archive ce8d874` 解包目录链接已有 node_modules，运行 `npm run check:languages`（1396 处中文调用、1457 个英文条目）、`npm run check:tests`、`npm run build`（含 tsc --noEmit）全部通过。Vite 有原有体积警告，入口 940.00 kB，gzip 311.56 kB。
- 在同一归档构建后运行 `GOPROXY=off go test -count=1 ./...`、`go vet ./...` 和 `go -C server/bench test ./...` 通过。7 包有测试，cmd/signald、internal/game/driver 和 bench 无测试。首次普通 Go 命令不启用浏览器。随后 `WEAVORA_BROWSER_TEST=1 go test -race -count=1 -json ./...` 49 个顶层项全过，无跳过，含本机嵌入式客户端和 IPv6 回环浏览器收集。
- 导出 `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 GOPROXY=off`，`go test -c -o "$CHECK_DIR/f-win/" ./...` 和 `go vet ./...` 均通过，生成 7 个测试程序，未在 Windows 运行。

## F2 · 独立释放证据 ba656a0

只读审查发现 A1 的 priorClosed 断言放在手动 lateClose 之后，而退休回调本身会触发释放。已修订 A1 证据并前移断言，拆分通知、带 ack 的确认、2499/2500 毫秒边界，同时保留迟到回调后的检查。`npm run check:tests`、`node_modules/.bin/tsc --noEmit`、Prettier 和 `npm test -- tests/rtc/path-ownership.spec.ts tests/network/path-switch.spec.ts tests/network/probe-ice.spec.ts --workers=1 --forbid-only` 12/12 通过。另据基线和本版代码修订 D0 中协助撤销不扣命令额度的表述。

在独立归档用同版 path-ownership.spec.ts 和 `--grep 'game commits before'`。只移除 DirectUpgrades.moved 最后的 release，两条报文用例失败，定时用例通过。只移除 Link.retire 安排的定时器，前两条通过，定时用例失败。两者都移除时三条都在手动回调前因 priorClosed 仍为 false 失败。均为刻意的反例，主工作树实现无变化。

## F3 · 报告路径和历史 2ea3193

审查指出报告可能漏掉 Git 转义过的文件名，未暂存的删除仍在索引清单。新测试在独立临时仓库先复现原工具两个失败（漏掉中文路径，打开已删除文件报 ENOENT）。文件名和历史改用 NUL 分隔，工作树核对现存文件。复跑 `node --test scripts/architecture-report.test.mjs` 2/2，覆盖中文改名、类型回边、同改记录、有空格的未跟踪替代文件、未暂存删除。node --check、Prettier 及 git diff --check 通过。固定第二参数 0610ce4，第一参数分别为 0610ce4、ce8d874 和 worktree，修正前后三份完整报告对应 cmp 均一致。

## F4 · 全量与只读复核 2ea3193

- 用 `git diff --stat ce8d874..2ea3193` 与针对 src、server、internal、构建清单的 `git diff --exit-code` 核实两次提交后只有测试、工具和交接差异。无版本、CI、依赖、数据库结构或部署调整。全量运行时不编辑被测源码及测试。
- 三个隔离只读会话先核对从 0610ce4 到 ce8d874 的差异，分别审查连接与分派、会话与文件、跨端及报告。另一独立会话核对到 2ea3193 的 68 个变更文件。均先看实现和测试后核对 A–F，未运行测试。未发现阻断产品行为的新增问题。审查促成 F2 的断言、D0 的协助撤销说明、F3 的扫描修正及下列迁移断言补强。主执行者另核对原测试，5 个移除行均为直接设置 links 的夹具语句，已换成按实例登记，原断言未删。
- 额外隔离检验。在候选归档暂时取消 fileTransfers.ts 的通道关闭身份判断，三项迁移用例仍绿。另在 rtc.ts 模拟迁移后第 3 次起丢游戏包，原用例只有通知路径报错，因为最近事件为 ack，另两项仍读出上次的 new.game。两处同时注入时也只有通知项报错。故障未写回仓库，需验证逐次送达和新通道确认断点。

### 原有风险的独立复现

在 0610ce4 和 2ea3193 两份独立归档使用同一临时 Chromium 探针，按 tests/rtc/rtc.spec.ts 的匿名席位场景，以真实的本机 WebRTC、签名手动邀请和合成音轨建房。保持原 Link 活跃且有文件通道。用原设备创建第二个来宾实例，分别在 join 前令其复用原成员 ID，或只释放原席位锁保留 previousMember。各做正常和仅在新 Link 发送 welcome 时将控制通道 bufferedAmount 模拟为 600000 两组。下一微任务比较成员、当前实例、设备绑定和文件通道。

| 成员 ID | 正常发送 | 发送返回 false |
| --- | --- | --- |
| 同一 ID | 保留席位，换用新连接、文件通道 | 失去旧席位、设备绑定、连接及文件通道 |
| 新 ID 恢复 | 移除旧 ID，使用新连接、文件通道 | 旧席位、设备绑定、连接和文件通道保留 |

初始条件和四组布尔结果在两版逐项一致。基线 rtc.ts 1873–1892 与候选 1867–1882 中同 ID 时调用 remove。预期应明确发送失败时能否保留仍合格的旧席位，同时考虑重复登录和授权撤销。未改变重准入策略。此探针注入了重用 ID 和背压，不能据此估算真实故障率。另复跑 [E4a](E.md) 客户端探针，活动房仍无主动 follow，普通房能发起，符合基线观察。

### 同版服务回环与脚本检查

候选 2ea3193。所有接口只连本机，临时目录和合成账号。使用 F1 的调试版 Rust 主站。首次在 F1 归档直接 go build 因找不到有效的 Git 仓库而结束（VCS 状态 128），接口未运行。确认与工作树服务代码无差异后，在本分支用 `GOPROXY=off go build -p 1 -o "$CHECK_DIR/go-signald" ./cmd/signald` 成功，保留正常 VCS 检查。以下命令退出码均为 0。

- `node server/check/check.mjs <binary>` 分别以 Go、Rust 运行，各 5 组通过，覆盖房间建立、身份隔离、离开和接任、畸形消息、容量和限流。
- `node server/check/registry.mjs "$WEAVORA_SIGNAL_BIN"` 和 `node server/check/numbers.mjs "$WEAVORA_SIGNAL_BIN"` 各 3 组通过，覆盖目录、审核、撤销与容量。对 accounts、guest_turn、rooms_recovery 逐一运行 `python3 -B server/check/<名称>.py "$WEAVORA_SIGNAL_BIN"`，分别 16、12、5 项通过。
- `bash -n server/install.sh` 通过。指定 TURN_SERVER 及其 LD_LIBRARY_PATH 后，`python3 -B -m unittest discover -s server/check -p 'test_*.py' -v` 共 65，59 通过，0 失败，6 跳过。包含真实本机 coturn 鉴权及授权策略。缺 Nginx 4、Caddy 1、Certbot 5.4 虚拟环境 1。只运行测试和语法检查，未执行系统安装。

### 审查补充与范围限制

- **已复现的类型边界**。src/contract.ts 143–156 为浅层只读。在临时目录继承项目 tsconfig，以同版 contract 声明 `report: DiagnosticRoom` 与 `game: GameRoom`，用 `node_modules/.bin/tsc -p <临时目录> --pretty false` 检查。故意写入 report.state.phase、调用 report.leave、game.state.members.pop、读取 game.state.messages 或调用 game.kick，恰好 5 项编译报错。单独保留 report.diagnosticReport、game.game 和两种嵌套写入后编译通过，说明 report.state.members.pop() 和 game.state.members[0].ip 赋值仍可编译，未执行这些动作。未发现本轮消费者实施此类写入。未引入深冻结或复制。
- **静态风险**。src/session/gameSession.ts 48–64 中 ready / progress 若在 open 返回前同步触发，会提前引用局部 link。原 main.tsx 的 toggleGame 也依赖异步，现有 platform.ts 的 WebSocket 和定时器回调满足。本轮测试同步关闭回调、打开抛错和迟到结果，未引入同步打开实现。
- **原生现场待验**。internal/game/bridge.go 95–98 与原 109–112 顺序一致，启动已取消但打开迟返时，有可能在最后一次取消检查前短暂绑定诊断套接字。Go 竞态及取消测试验证退出与关闭，未测真实网卡短时可见性。未移动锁或调整并发策略。

### 首轮完整浏览器回归

2026-12-26 03:21 UTC，2ea3193，Linux x86_64、Chromium 158.0.8127.0、Playwright 1.66、同版 Rust 调试服务、coturn 4.6.1 回环 UDP。`WEAVORA_TEST_PORT=5273 PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/f-full.json" node tests/with-coturn.mjs --workers=1 --forbid-only --output="$CHECK_DIR/f-full-out" --reporter=list,json`，78 文件 562 项，561 通过、1 失败、0 跳过，报告中每项仅 1 次结果，无运行器错误。耗时 1697.1 秒，退出码 1。执行期间未编辑被测文件。同机 4 核，有隔离审查探针，后段还有低优先级服务检查，未采集逐事件 CPU 负载。

第 243 项 `hotspot, mobile hosts, hidden IPv6`（tests/network/hotspot.spec.ts:179、297）运行 1617 ms。已检查成员连通，要求连接轮次 [1]，实际 [1,2]。失败发生在选择的路径与双向媒体完整检查前，未把此项计为通过。家庭端主持的对应场景通过。未更改测试、超时、候选策略或重试次数。

### 单例复现、诊断与归因

- 把 2ea3193 与 0610ce4 分别用 `git archive <rev>` 解包，逐个对照 `git ls-tree -rz <rev>` 列出的 461、433 个文件内容，均相符。共用同一套锁文件依赖和 Chromium，分别用本版服务（基线另用 `cargo build -j 1 --locked --manifest-path <基线归档>/server/Cargo.toml`）。首轮结束后串行运行 `node tests/with-coturn.mjs tests/network/hotspot.spec.ts --grep 'hotspot, mobile hosts, hidden IPv6$' --workers=1 --forbid-only --reporter=list,json`。候选 2100 ms、基线 1642 ms，均原样在 297 行因 [1,2] 失败。**基线可复现，仍属未通过项**。
- 改换方法，仅在额外归档测试侧包裹 guest 的 Link.timeout。在 280/500 ms 的第一轮回调前记录时长、触发及 directHandshake 布尔值，不改判定。未注入延迟。移动端主持时两版均触发 280 ms 且该连接尚无可见握手进展，主持端均收到两轮，断言失败。把主持对调为 home，两版也出现过此计时状态，但实际都只收到一轮且测试通过。已有自然失败，未再注入计划中的 350 ms 阻塞。
- 再换两份原始归档，只在 `tests/network/hotspot.spec.ts` 的 guest.joinLink 前给 guest 的 trace.record、sendDescription 加同栈时间戳，只记相对毫秒、事件名和轮次，运行 `--grep 'hosts, hidden IPv6$'`。额外对照在原断言失败时执行原有路径断言与双向 play，再抛出原错误。基线移动主持时，第 1 轮调用发送在 204 ms，484 ms 进入 failed，488 ms 准备第 2 轮，497 ms 首轮 ICE 连通，504 ms 调用第 2 轮发送，534 ms 首轮获选。主持收到 [1,2]，该项失败，另核对 IPv6、双向聊天、Opus 和游戏包均成功。基线家庭主持通过。候选移动主持时 217 ms 发送，448 ms ICE 连通，488 ms 首轮获选，未进入第 2 轮。候选家庭主持时虽启动第 2 轮准备但先选定第 1 轮，未调用第 2 轮发送。此组候选两项通过。探针改变了观测开销，不能抵消原样失败。
- `src/network/joinRace.ts:43–51` 单方显露 IPv6 且共用 IPv4 时 280 ms。rtc.ts:3339、3359–3460、3491–3510 的逻辑会保留原路径并行竞争，有已验证握手进展才给宽限。两版 connect、signalReply、reply、acceptFor、settle、takeReverse、warmLink、checkReply 方法逐字相同，JoinRace、Link、identity、transport 和两份原夹具也没有变更。证据支持额外尝试与首轮成功的时序竞争，不能据此推算发生率。后续若考虑调整发起时间或对外可见的尝试次数，需单独权衡慢路径与失败恢复。此次保留原行为。

### 本机中转清单与附加传输

2ea3193，与首轮同环境。按 .github/workflows/windows.yml 选择，`WEAVORA_SIGNAL_BIN` 指向同版 Rust，指定 B1 的 coturn 可执行文件与库目录。每场用新的本机服务配置，临时输出在 CHECK_DIR。

```sh
cases=$(node scripts/check-turn-cases.mjs --grep)
PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/f-turn.json" node tests/with-coturn.mjs \
  tests/rtc/rtc-turn.spec.ts tests/rtc/rtc-club.spec.ts tests/rtc/mesh-turn.spec.ts \
  tests/network/hotspot.spec.ts tests/network/join-speed.spec.ts \
  --grep "$cases" --workers=1 --forbid-only --output="$CHECK_DIR/f-turn-out" --reporter=list,json
node scripts/check-turn-cases.mjs "$CHECK_DIR/f-turn.json"
for protocol in tcp tls; do
  WEAVORA_TEST_TURN_TRANSPORT="$protocol" node tests/with-coturn.mjs \
    tests/rtc/rtc-club.spec.ts -g center-issued --workers=1 --forbid-only \
    --output="$CHECK_DIR/f-turn-$protocol-out" --reporter=list
done
```

UDP 32/32，324.0 秒。名单脚本确认 32 项唯一、无失败、跳过、重跑和额外用例。此名单不包含前述隐藏 IPv6 单例。TCP、TLS 各 1/1（11.7、11.5 秒），覆盖主站凭证、双向合成音频、消息、游戏包、视频和反向文件，并读取双方实际选中的中转协议。TLS 使用临时浏览器信任库。

同版服务再运行 `node server/check/landing.mjs "$WEAVORA_SIGNAL_BIN"`、`node server/check/client.mjs "$WEAVORA_SIGNAL_BIN"`。入口文档由本机服务提供，模拟域名请求由路由拦截。双语、邀请片段隐私、三客户端、凭证轮换后沿用游戏地址和服务退出后聊天通过。另跑 `GOPROXY=off go -C server/bench run . -rounds 1 -settle 100ms "$CHECK_DIR/go-signald" "$WEAVORA_SIGNAL_BIN" > "$CHECK_DIR/f4-bench.csv"` 及 `python3 -B server/bench/summary.py "$CHECK_DIR/f4-bench.csv"`，两版各 128 房间、384 来宾、512 回环连接、384 次往返，最后均为 0 连接。单轮调试构建不作性能承诺。

首轮全量有上述基线失败，未签为全绿。F5 仅增强已独立通过的换线测试，不依赖隐藏 IPv6 的连接时限或具体握手轮数。

## F5 · 迁移可观测性 398fef0

应独立审查意见，仅给 `tests/rtc/path-ownership.spec.ts` 增加 17 行。每次调用 game 都单独检查新发一帧，原有最后事件和完整次序断言保留。重放旧 file 关闭并等旧实例释放后，发送匹配任务的零偏移、32 字节初始摘要和远端未暂停的 checkpoint，要求仅新通道回送 resume 且本端仍暂停。

- `npm run check:tests`、`node_modules/.bin/tsc --noEmit`、Prettier、差异及暂存检查通过。`npm test -- tests/rtc/path-ownership.spec.ts tests/network/path-switch.spec.ts tests/network/probe-ice.spec.ts tests/files/file-transfers.spec.ts --workers=1 --forbid-only` 32/32，18.5 秒。
- 另用临时归档单独模拟两种错误。一是 fileTransfers.ts 的 onclose 无条件 detach，二是 Room.game 在新直连成为主连接后从第 3 次发送开始丢包。两次均先运行以上双类型检查，再以 `npm test -- tests/rtc/path-ownership.spec.ts -g 'game commits before' --workers=1 --forbid-only --reporter=json` 核对。每次 3 项均因对应新断言失败，无运行器异常。与 F4 原断言的结果对照，6 个故障组合全部检出。仓库没有注入故障。

## F6 · 最终测试候选 398fef0

完整提交 `398fef0550f2b2cda4777f76cf2ed123335e72bb`。2ea3193 之后仅 F5 的测试增加及文档。只读审查者再查从基线到此版的 68 文件总差异及新增部分，再看 F4/F5，确认原断言、时限均保留，未发现新增阻断项。其复核仅静态，未复跑实验。检查点用例验证恢复握手和暂停，完整文件另验。

### 边界复算

用同一脚本、相同 Git 历史，按 [A0](A.md) 和 [E6](E.md) 的范围测量。执行 `node --test scripts/architecture-report.test.mjs` 2/2，再分别执行 `node scripts/architecture-report.mjs <rev> 0610ce4`，rev 为 0610ce4、398fef0 和 worktree。基线与 A/E 原始数据一致，候选与 F3、当前工作树除 revision 外逐项相等。

| 项目 | 0610ce4 | 398fef0 |
| --- | ---: | ---: |
| 运行时环 / 含类型的环 | 0 / 1（14 文件） | 0 / 0 |
| 指定契约和适配器至 UI 或具体实现的最短路径，运行时 / 含类型 | 0 / 6 | 0 / 0 |
| RTC 当前表直接登记 / 删除点 | 3 / 2 | 1 / 1 |
| TS 与 TSX 文件 / 行 / 分支 | 104 / 29887 / 7974 | 113 / 30395 / 8019 |
| Go 文件 / 行 / 词法分支 | 28 / 4278 / 839 | 29 / 4294 / 839 |
| Rust 文件 / 行 / 词法分支 | 15 / 6960 / 920 | 15 / 7024 / 923 |
| rtc.ts 行 / 分支 / 最大函数分支 | 4210 / 1861 / receive 103 | 4119 / 1831 / signalReply 69 |
| main.tsx 行 / 分支 / begin 分支 | 1593 / 444 / 44 | 1493 / 384 / 23 |
| fileTransfers.ts 行 / 分支 / 最大函数分支 | 1055 / 402 / 回调 114 | 1023 / 389 / transferCommand 39 |
| accountResponse.ts 的 validResponse 分支 | 89 | 81 |
| bridge.go 分支 / 锁获取线索 | 27 / 2 | 27 / 2 |
| rooms_session.rs 行 / 词法分支 / SQL 写入线索 | 642 / 65 / 26 | 706 / 68 / 26 |

本轮把连接和会话的写入收回到明确的所有者，解开类型引用，关键分派函数更小。总代码量和分支数有增加，Rust 口径含内联测试。App 仍有 206 个分支，signalReply 和 refreshOnce 各 69、38，仍需谨慎维护。静态计数覆盖范围有限，不能证明没有运行时竞态或授权问题。

### 真实计时与大厅附件

398fef0，保持 WEAVORA_SIGNAL_BIN 指向同版 Rust 服务。以下两条为仓库按环境变量额外启用的用例，未计入首轮默认 562 项。均为单 worker，使用独立输出目录和 list,json 报告。

- `WEAVORA_TEST_SESSION_MINUTES=15 npm test -- tests/rooms/club-soak.spec.ts --workers=1 --forbid-only` 1/1。实测 900 秒、61 次双端采样，原连接对象、租约 epoch 与游戏地址保持。每次要求双向模拟游戏包和文字、媒体增长且无重新入场，结束时各收到 44936 和 44933 个音频包，两账号均可查询在线房间。此时长尚未跨过初始 30 分钟的临时登录空闲截止时间。
- `WEAVORA_CHAT_LIMIT=1 npm test -- tests/rooms/squads.spec.ts --grep '5 MiB hall file' --workers=1 --forbid-only` 1/1。5242880 字节逐字节比对一致，上传 23927 ms、下载 23343 ms，各 233 块，无 429，主动点击前无下载。传输中双向文字到达。

### WebRTC 直连文件与并行游戏包

398fef0，两个独立持久浏览器配置，全部请求本地拦截。按 [本机完整大文件传输](../../features/native-sharing.md#本机完整大文件传输) 运行 `node scripts/test-large-transfer.mjs <参数>`。源文件含跨界标记，每字节走真实数据通道。验证同意前零帧、暂停 3 秒不增长、恢复、帧偏移连续、总帧数、两端字节数、OPFS 长度、实际下载与源的 SHA-256 相同、移除缓存及进程退出清理。时间取脚本传输耗时，含暂停。游戏列为回送数 / 发送数（含暂停时段）及只在传输中采集的往返 P95，非原生游戏。脚本对游戏只要求存在回包，下表按日志另核对丢失数。

| 参数 | 字节 / 帧 | 用时秒 | 游戏回送 / 发送 | 传输中 P95 毫秒 | 文件结论 |
| --- | ---: | ---: | ---: | ---: | --- |
| --smoke | 8388745 / 513 | 7.032 | 无 | 无 | 通过 |
| --smoke --game | 8388745 / 513 | 12.578 | 633 / 633 | 4.8 | 通过 |
| --sample | 134217865 / 8208 | 18.078 | 无 | 无 | 通过 |
| --sample --game | 134217865 / 8208 | 37.642 | 1883 / 1883 | 5.4 | 通过 |
| --game | 4296016009 / 262690 | 750.554 | 37443 / 37443 | 5.3 | 通过 |

5 组都以同一份 RTC 模块代码运行，进程正常退出，检查临时目录没有遗留测试配置。完整文件为 4 GiB 加 1 MiB 和 137 字节，在 2 GiB、4 GiB 处跨界，实际下载与源的 SHA-256 均为 `9563a3627bfa9a4ccb49656849c44bab91c478d1a073e4887889d0255ccbd40d`。平均 5.459 MiB/s。游戏并发时 37414 个回包在 100 ms 以内，29 个超过 100 ms，最长 280 ms。全程合成载荷，无真实网卡、运营商网络或系统保存窗口结论。

## F7 · 独立归档复验 398fef0

从 0610ce4 到最终测试候选，共 68 文件。逐一检查 29 个代码、测试、工具提交，后继交接均含对应 SHA。候选之后仅更新本轮记录。版本、依赖、锁文件、AGENTS.md、CI、安装和发布配置均未修改。所有命令在本地完成，使用 [范围](../REFACTOR_SCOPE.md) 的既有工具与锁定依赖。Cargo 离线，Go 使用 GOPROXY=off。

| 范围和命令 | 最终复验结果 |
| --- | --- |
| 工作树 `git diff --check 0610ce4..HEAD`、`npm ls --depth=0`、`node --check scripts/architecture-report.mjs`、`node --test scripts/architecture-report.test.mjs` | 均通过，工具 2/2 |
| 对本轮更改的 50 个 TS/TSX/MJS 文件用 `node_modules/.bin/prettier --check`，6 个 Go 文件用 `gofmt -l` | 均通过，gofmt 无输出 |
| `cargo fmt --manifest-path server/Cargo.toml --check`、`cargo clippy --locked --manifest-path server/Cargo.toml --all-targets -- -D warnings`、`cargo test --locked --manifest-path server/Cargo.toml`、`cargo build --locked --manifest-path server/Cargo.toml` | 全过，Rust 81/81，0 忽略 |
| 下列检查用 `git archive 398fef0` 新归档，链接既有 node_modules，`npm run check:languages`、`npm run check:tests`、`npm run build` | 通过。1396 / 1457，含 tsc --noEmit。Vite 仍有大块警告，入口从 935.78 到 940.00 kB，gzip 从 309.30 到 311.56 kB，分别增加 4.22、2.26 kB |
| `go test -count=1 ./...`、`go vet ./...`、`go -C server/bench test ./...`、`WEAVORA_BROWSER_TEST=1 go test -race -count=1 -json ./...` | 全过，竞态模式 7 个有测试的包，49 个顶层项，0 个测试跳过或失败。cmd/signald、internal/game/driver、bench 无单测 |
| 指定 GOOS=windows、GOARCH=amd64、CGO_ENABLED=0 运行 `go test -c -o "$CHECK_DIR/f7-win/" ./...` 及 `go vet ./...` | 通过，7 个测试程序。仅交叉编译与静态检查，未执行 |

### 最终浏览器套件

归档内 461 个跟踪文件的内容逐个对照 Git 对象，全部相符。继续使用 F4 同一工具链，WEAVORA_SIGNAL_BIN 指向刚刚构建的主站。本次不并行运行其他套件或构建。目标是让 F5 新断言经过完整测试顺序，并检查临时登录跨过初始空闲期限后的活跃状态。

```sh
export WEAVORA_TEST_PORT=5273 WEAVORA_TEST_SESSION_MINUTES=32
npm test -- --list --forbid-only
PLAYWRIGHT_JSON_OUTPUT_FILE="$CHECK_DIR/f7-all.json" node tests/with-coturn.mjs \
  --workers=1 --forbid-only --output="$CHECK_DIR/f7-all-out" --reporter=list,json
```

额外启用的是原有 club-soak。测试夹具调用 login 时沿用 `remember=false`，主站 account.rs 的 IDLE 为 30 分钟，由客户端正常轮询维持活跃。本项 1/1，实测 1920 秒、128 次采样，双方原连接、游戏地址、租约代次和音频接收均正常，模拟游戏与聊天双向到达，末次收到 95851 与 95859 个音频包。最后双方均能从主站查询在线房间。只验证活跃期间的续期。

2026-12-26 04:34 UTC 启动，3642.1 秒，退出码 0。**79 文件 563/563 通过**。解析 list 与 JSON，以文件、分组和测试标题组成多重集合，核对每个 spec 只有一项、预期为 passed、只有一次结果、retry=0 且实际 passed，运行器错误、失败、跳过、重试、缺项均为 0。测试后归档 461 个跟踪文件仍与 Git 完全一致。

- 包含原始 529 项、新增 33 项常规测试、原有可选长会话 1 项。F4 与本次的默认部分清单一致，均无原始用例消失。F5 只加强现有断言。独立 TURN 名单的 32 个标题在本轮也各有 1 项。
- 按目录计 account 37、chat 7、files 46、game 25、invites 41、media 49、network 159、relay 40、rooms 54、rtc 64、ui 41。单独启用的跨 4 GiB 文件及大厅 5 MiB 测试不重复计入。
- 家庭与移动主持隐藏 IPv6 在本轮分别 4.5、3.7 秒通过。F4 首轮及两版原样复现的失败仍需保留，未修复或放宽这个时序约束。

## 现场验收与待定事项

以下步骤供授权后的独立现场验收，**本次未执行**。按 [Alpha6 现场命令、W1–W5 和 G0–G6](../../releases/alpha6-phase1.md#现场记录表) 留下版本、环境、步骤、实际结果和未能覆盖的条件。只用自有测试设备、同版隔离服务和合成账号，记录代号，保留系统防护。

1. **Windows 10/11 x64**　核实系统路由和测试网段无冲突，按[原生命令](../../releases/alpha6-phase1.md#windows-原生验证待执行)检查交互桌面、WebView2、托盘和快捷键。经设备所有者同意并核验 Wintun 签名后，运行 TestWindowsAdapter，记录 10 次往返和退出清理。分别验证便携版和安装版。
2. **授权和释放**　分开执行手动拒绝、等待超过 90 秒、授权期间换房或离房、旧回调晚到和手动重试。核对没有自动再次请求，不会影响新房。确认关麦、停止共享、退出及异常退出后，临时地址、助手、诊断端口和路由回收。记录异常迟到时诊断端口是否短暂出现。检查默认路由、防火墙、DNS 无改变。
3. **真实局域网与跨网**　A、B 先作同局域网原生游戏对照，再分接家宽与移动热点。保留第三台 C，轮换主持和游戏开服者。分别测直连、被迫中转、恢复直连以及断网 3 秒和 15 秒。检查原设备重新入座、满房替补、唯一接任和权限隔离。分别完成至少 30 分钟直连和中转实际对局，记录搜房、入局、同步、语音、重连和游戏最终结果。
4. **并行数据和界面**　在切线时开启语音、游戏和指定观看者的真实共享，传输超过 4 GiB 文件，暂停再恢复。两端用 `Get-FileHash -Algorithm SHA256` 核对，另测撤销观看、系统停共享、保存取消和磁盘不足。中英文、缩放及托盘场景检查采集指示和关闭动作，重复入退十次后比对资源。
5. **原有风险单独决策**　F4 的隐藏 IPv6 冗余尝试、同 ID 重入发不出 welcome 时旧席位丢失、[E4a 活动房到期读值和接任](E.md)、E5b 响应接收范围均未更改。修改产品时序、重准入、认证和协议前应先确认预期。浅层只读、同步回调假设、主站写事务排队和大块体积见前文，暂无新回归证据。Linux 386 执行和选配 Python 工具缺口见 [E2](E.md)、F4。未运行 Windows 真机、实际游戏或跨运营商测试、安装器打包、容器安装、公网验证、发布或部署。

## F8 · 提交与记录核对

逐项核验本轮 29 个实现、测试和工具提交。每个提交都能在阶段证据标题和下一次交接快照中找到，逆序表与 `git log --first-parent` 的非文档提交逐一吻合。首次临时核验只取了每个标题的第一个提交号，漏读了 A0 同行的 6988e48。改为提取每行的全部提交号后核对通过。报告与交接的相对链接和标题锚点均可定位。未把临时核验设为 CI 规则。

## 在新目录恢复本地副本

如使用本次离线 Git bundle，先用 `git bundle list-heads <文件>` 核对 work 与 refactor/local-architecture-0610ce4。用 `git clone --branch refactor/local-architecture-0610ce4 <文件> <新目录>` 在新目录检出，核对 HEAD、状态和基线祖先。bundle 只含已提交的源码、文档及历史，不含依赖安装目录、浏览器、构建产物、用户配置或临时日志。复验前按项目说明准备对应环境。原工作区无需切换分支。

## 仅供选择的回退方案

原 `work` 仍指向固定基线，独立分支保留所有小步提交和证据。检查点 `043b9db` 只有范围、进度和入口。只需使用原实现时，可在干净的独立目录检出基线。**本次没有执行回退、合并或对外操作。**

- 若要撤销单一变更，先在副本核对分支、基线祖先、未提交和未跟踪文件。用 `git show <SHA>` 检查实现、测试及后续依赖。经确认在新的本地分支按相反顺序使用 `git revert <SHA>`，每步复跑对应证据命令，冲突则暂停并保留现场。仅撤销记录时不要把原有结果当作新代码证据。
- 下表按阶段列出逆序。整批回退先撤依赖者再撤被依赖者。F 的换线断言依赖 B。E5a 与 E4a 是修改前的行为测试，可先保留这些测试验证旧实现。B 的测试夹具后来使用 PeerLinks，撤销 B1 时须一起恢复原登记方式。若需完全恢复，按 `git log --first-parent --oneline 0610ce4..HEAD` 对照全部交接，文档按实际状态另行更新。不得强制覆盖、改写历史或清理他人文件。

| 逆序 | 实现、工具或测试提交，左侧先撤 | 复查重点 |
| --- | --- | --- |
| F | 398fef0 → 2ea3193 → ba656a0 | 迁移测试与扫描工具，各自可独立处理 |
| E | ce8d874 → e15ee55 → 900ae3d → 20fcf67 → 57b8fb8 → 6512db5 → f2455ab → 38078e3 | 契约、租约、适配器、原生桥及竞态 |
| D | 03ad8fb → b5a4ef5 → 2342a4e → f19ff13 → ce56117 → f030c93 → 34391db → 9fb7d78 | 类型依赖、文件授权与控制消息，D0 矩阵为 c66eff5 |
| C | 03588ca → 82df60f → 219cbff → ee880e7 | 依次验证游戏、启动、入房与退出 |
| B | 6920760 → 74840aa | 先恢复换线编排，再恢复连接表及测试布置 |
| A | f54371c → e5aa6d3 → 1c9852e → 6988e48 | 行为测试适合保留到最后。扫描脚本撤销前须先处理 E6、F3 |
