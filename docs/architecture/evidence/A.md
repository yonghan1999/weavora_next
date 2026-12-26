# A · 基线与行为保护

## A0 · 原实现 0610ce4，报告工具 6988e48

2026-12-26。仓库及工具链见[范围](../REFACTOR_SCOPE.md)。启动时 `work`、HEAD、origin/main 一致。按 AGENTS.md 复核交接、版本和工作流，现有进度记录中的历史结果未计入本轮。原实现没有专项历史评审脚本。两位只读审查者分别核对 RTC 与跨端路径，以下风险由源码和实测分开列出。

### 可复跑的测量

```sh
node scripts/architecture-report.mjs 0610ce4
node scripts/architecture-report.mjs worktree 0610ce4
```

第二参数冻结同改历史，第一参数也可用目标提交。逐文件 JSON 重新生成即可。基线两次输出去掉 revision 后逐项相等，主表写入行号断言通过，`node --check` 及仓库 Prettier 检查通过。

- 扫描 src 的 104 个 TS/TSX、main.go 与 internal 共 28 个 Go、server/src 的 15 个 Rust 文件。排除声明与独立测试文件，原生文件内联测试仍计入。行数去尾空行。TS 使用现有 Prettier 解析语法树，累计条件、循环、非默认 case、catch、三元和逻辑表达式。函数单列时嵌套函数另计。原生去除常规注释、双引号和反引号后计 Go 的 if/for/case、Rust 的 if/for/while/loop/match/箭头及两端的逻辑与或。词法计数含近似值，不能跨语言比较或充当验收阈值。
- TS 相对源码导入与再导出去重，分别包含或排除显式 type。按强连通分量算环，不含动态拼接、外部包、CSS 或原生调用。基线运行时环 0，含类型时有 1 组 14 文件，以 contract.ts 引用的具体实现为核查起点。TS 写入只数直接 `this.字段.add/set/delete/clear`，另按实际赋值和异步回调核查。原生分别统计锁获取调用及显式 SQL 写语句线索。
- 基线共 49 个非合并提交，用 `git log --no-merges -M --name-status` 倒推 Git 识别到的重命名，R 行不计入同改。同一提交两路径同时有其他记录即计一次，含大批量提交，不代表因果。高风险涉及跨异步边界的共享资源、身份和不可逆输出，中风险为已有隔离但涉及多端协议的模块，低风险为展示、纯格式化及无状态映射，本轮不动展示层。

| 位置与风险 | 行 / 分支 | 本地导入含类型 / 运行时 | 状态、写入与同改证据 |
| --- | ---: | ---: | --- |
| rtc/rtc.ts 高 | 4210 / 1861 | 28 / 27 | 157 处集合操作。Room 的 links 在 1554、2946、3016 登记，2819、3851 删除。receive 单函数 103。27 次中与 main 同改 21、Link 20 |
| rtc/rtcLink.ts 高 | 621 / 187 | 9 / 7 | 单连接 PC、通道、关闭和超时，retire 清旧回调。20 次均与 Room 同改 |
| main.tsx 高 | 1593 / 444 | 33 / 31 | React 引用持当前会话、离开承诺、申请与游戏桥。leave 258、enter 432、begin 477、toggleGame 717。26 次中与 Room 同改 21 |
| files/fileTransfers.ts 高 | 1055 / 402 | 8 / 7 | 每通道命令回调 114，Job 持方向、设备、写盘与续传代次，6 次均与 Room 同改 |
| rooms/roomLease.ts 高 | 628 / 178 | 9 / 6 | 刷新与离房持有主站租约，5 次均与 rooms_session.rs 同改。与网络及游戏代次分离 |
| relay/peerRelay.ts 中 | 752 / 262 | 10 / 7 | 本地代转授权、限流、解封后只进入普通成员消息。4 次均与 contract 同改 |
| main.go / internal/game/bridge.go 高 | 186 / 31，142 / 27 | Go 桌面与游戏桥 | 主程序校验来源与本地凭据。桥接独占租约、写锁、原子指针及取消。6 次中与 platform.ts 同改 5 |
| internal/game/activity_windows.go 中 | 101 / 21 | 系统表和匹配器 | 系统调用与纯字节匹配在同一构建标签内，1 次与桥同改 |
| server/src/rooms_session.rs 高 | 642 / 65 | Rust 事务、hall 与 rooms | 26 个 SQL 写入线索。主持租约、设备、发布和接任由同一事务推进，5 次均与 roomLease 同改 |
| server/src/account_http.rs 中 | 408 / 79 | 账号、邮件与数据库 | 3 处锁获取，阻塞任务内短持有，密码运算和邮件在锁外。4 次均与 account 同改 |

### 原始验证

环境用 `source /workspace/.weavora-tools/activate.sh`、`CARGO_NET_OFFLINE=true`，Chromium 158.0.8127.0，WEAVORA_SIGNAL_BIN 指向本次编译的 debug 程序。以下命令在仓库根执行。临时结果放仓库外的工作区 scratch，示例用 `$CHECK_DIR` 表示独立结果目录。无公网业务或真实账号。

```sh
cargo build --locked --manifest-path server/Cargo.toml
cargo test --locked --manifest-path server/Cargo.toml
go test -count=1 ./...
go -C server/bench test ./...
npm run check:languages
npm run check:tests
npm run build -- --outDir "$CHECK_DIR/original-dist"
npm test -- --list --forbid-only
WEAVORA_TEST_PORT=5273 npm test -- tests/network/path-switch.spec.ts tests/network/network-handover.spec.ts tests/network/join-race.spec.ts tests/rooms/host-transfer.spec.ts tests/rooms/transfer-signal.spec.ts tests/rooms/room-publication.spec.ts tests/files/file-transfers.spec.ts tests/rtc/rtc-admission.spec.ts tests/ui/link-status.spec.ts tests/game/game-adapters.spec.ts tests/rtc/parallel-mesh.spec.ts --workers=2 --forbid-only --output="$CHECK_DIR/a0-browsers-out" --reporter=list
```

Rust 80 通过，Go 7 个有测试的包通过，bench 与另 2 个包无测试。语言、类型、前端构建通过，Vite 有体积提示。原始发现 71 文件 529 项，所选 11 文件 64 项全部通过，耗时 58.8 秒。未用发现数代替执行数。

### 基线待查，未随重构改变

1. 静态差异。rtc.ts:1873–1892 的 welcome 发送失败时同 ID 与新 ID 的恢复路径对旧席位处理不同。需单独模拟发送拒绝再判断产品预期。
2. 静态风险。活动房 hall.rs:139–148 可能在主持到期后的 20 秒恢复窗仍返回旧 epoch 和 hostId，而 roomLease.ts:532–549 依赖这两项变化才 follow。普通房查询与此不同。建议在隔离时钟的活动房对照 get 与直接 follow，既有行为修正独立决定。
3. accountResponse.ts 对部分路径默认接受通用对象。契约测试可记录键与方向，收紧接收或认证规则不属本次。真实驱动、Windows 授权和运营商跨网留待现场。

## A1 · 连接和交接保护 1c9852e

`npm run check:tests` 与 `npm test -- tests/rtc/path-ownership.spec.ts tests/network/path-switch.spec.ts tests/rooms/transfer-policy.spec.ts --workers=1 --forbid-only` 通过 10/10，含新增 5 项。产品代码仍为基线。Playwright 暂停时钟，真实 Room、Link、PathSwitch、音视频收发器、文件和共享状态，对端 I/O 用合成帧模拟。验证候选失败回退、交接清理旧代次、旧路径已提交时提前晋升、文件批准前游戏先迁移、屏幕原令牌恢复、旧回调隔离和释放后的最终状态。A1 原断言不能单独区分确认、超时和手动回调，独立验证见 [F2](F.md)。初版夹具缺媒体收发器，3 项未进入断言，且 send 签名过窄。补足收发器与帧类型检查后通过，未更改产品时限。

## A2 · 授权迟到保护 e5aa6d3

`npm run check:tests`、`npm test -- tests/ui/link-status.spec.ts tests/game/game-probe.spec.ts tests/ui/desktop-locale.spec.ts --workers=2 --forbid-only` 通过 13/13，含新增 1 项。用虚拟时钟和 WebSocket 代理保存已派发的回调。手动取消、超时和退出后回放连接中、成功与关闭，新授权和重进状态不受影响。只计本人点击产生的 3 个请求，模拟桌面桥，未触发 UAC。

## A3 · 写盘与续传保护 f54371c

`npm run check:tests`、`npm test -- tests/files/file-transfers.spec.ts --workers=1 --forbid-only` 通过 19/19，新增 1 项。暂停时钟，阻塞 Chromium OPFS 写入，同时两次换通道。仅最终通道在写入完成后收到 8 字节和独立复算的前缀摘要。过期取消、错误方向与旧通道续传均无效，最终只确认一次，文件清理通过。A 共新增 7 项，均先在原始产品实现上通过。
