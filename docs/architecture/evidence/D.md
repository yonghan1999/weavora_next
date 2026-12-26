# D · 消息与业务边界

## D0 · 改动前的来源与权限矩阵

对照 `03588ca` 的 `src/rtc/rtcLink.ts:180–204`、`rtc.ts:442–476,1418–1476,1597–1840`、`relay/peerRelay.ts:488–580`、`files/fileTransfers.ts:188–241,299–476,523–577,1004–1056`、`media/screenShare.ts:168–216`。下表描述现有门槛，行序对应入口优先级。涉及限流、错误分类和旧回调时也保持处理顺序。

| 来源和阶段 | 角色与允许动作 | 拒绝或忽略路径 |
| --- | --- | --- |
| Link 的 control 流 | 选路回答方只认选定标记。进入 Room 须是存活的已选主路径，控制流已打开，Link 未关闭 | 非字符串、长度超过 64000、JSON 或同步处理异常按来源处理。房主来源关房，本机主持且来源活跃则移除，其他交 failed |
| 每条 Link 独立预算 | 所有来源 bye、房主来源 welcome、roster、refresh、denied、handoff、survey、hostBans、byeAck 保留通道 | 普通包上限 60，每 50 ms 恢复 1，扣后为负即丢弃，透支也计。免扣不授予动作权限。房主身份每包按 peer 和 owner 判断 |
| tracePing、tracePong、switch | 时钟限活跃且当前实例。切换先于准入分支，允许在候选上交换，限匹配密钥、meshEpoch、辅助或旧新实例 | 不匹配即止，不转成员消息 |
| 未活跃的 hello | 本机主持、非 mesh、非直接升级候选。主站房先凭链路设备和 proof 验成员并核对验证尝试，再与普通房共用准入检查 | 交接中、密钥、容量、密码、有效期、账号、封禁与旧席位不符，发送 denied 并丢弃。证明失败标 membership |
| 未活跃的 welcome 与 denied | 限房主来源，排除直接升级候选。名单成功才激活、停入房计时和启动 mesh。主站房离线主持返回成员拒绝时交由中心恢复 | 其他房主拒绝按满员、成员、密码或撤销关闭。其他消息不进入活跃阶段 |
| 活跃 pathMoved、meshChallenge、directProbe、retryDirect | 换线限当前链路及密钥。挑战需主持、信令能力、非交接、已连双方及按方向 10 秒间隔。直连探测限 TURN 且文本 ≤60000，重试限较小 ID 发起 | 失败短路或无匹配动作。探测异步异常不扩大到房间 |
| 活跃 directPeers、acceptedHost | 先由主站接任调查消费 directPeers，临时房交接对象处理 directPeers 与 acceptedHost | 按各自调查令牌及队友检查。主站租约 epoch、RTC meshEpoch 和游戏代次独立 |
| 当前活跃房主 survey、hostBans、handoff | 字符串令牌调查有效 2 秒。封禁最多 256 个 87 字符键。仅无主站准入的临时房接收 handoff | 键列表不合法抛错，过期链路不能触发这三类动作 |
| 活跃 byeAck、bye、routes | 房主确认离开，房主踢人或掉线分开处理。其他来源需当前链路，本机主持可确认。routes 交中继报告校验 | 离开确认再核实例，其他来源不取得踢人权 |
| 活跃 refresh、sync、warmMesh、roster、mesh | 房主刷新限已有路由和 22 字符代码，变更先撤销授权。仅本机主持响应 sync。预热线路需房主在线且有空位。房主 roster 需 PC connected，主站与临时房名单分支不同。mesh 文本 <60000，主持转发时重写来源，成员只收房主对已知目标的消息 | 不为未声明分支补充新的权限或限制。非法名单沿用异常出口。未匹配控制包落入成员分派 |
| 直连成员或中继解封后的 peerMessage | 仅已知成员。peerLeft 限非主持。peerMesh 按中继使用、ID 顺序、共享请求和离线条件处理。chat 非空 ≤2000，image 需合法图和 ID，recall 绑定真实来源，user/flags 经筛选 | 忽略未知成员或未知动作。不信任包内来源，不把中继成员包送入房主分派 |
| 中继普通与快速流 | 当前直连、成员与密钥，字节与包预算先于解析。按路径、实例和存活检查，按序解封。准备阶段只收对应 switch 或 ready 和资料，活跃阶段处理 nativeVoice、ping/pong、成员消息 | 不匹配路径、代次、角色或预算不进入业务。游戏和语音另按会话及在途数检查 |
| 游戏二进制与共享控制 | 游戏要求 ArrayBuffer、当前路径或有密钥的换线候选、gameAllowed，GameDelivery 再核挑战、去重和接收阶段。共享限当前 peer、预算、32 字符和 22 字符令牌，watch 要本地会话和观众授权，恢复需同一 offer | 候选未批准不得投递游戏数据。共享超预算断开该共享，旧监看和停播不跨令牌 |

### 文件流

| 方向与阶段 | 允许动作 | 拒绝或忽略路径 |
| --- | --- | --- |
| 当前 peer 的 channel | 二进制分普通与协助。文本 ≤4096、22 字符 ID，除 assistGrant 外 ≤1024 | 旧通道、坏 JSON、坏 ID 与未知任务忽略。每通道命令和 offer 两个预算，取消和确认不被 offer 耗尽 |
| 接收 offer、协助路由 | 名称、大小、重复和频率先于占用检查，忙回 busy。协助双方须不同、路由和组可用。撤销核协助方与种子身份，不扣命令额度。拉取、掩码、存储匹配目标后扣额，再按角色处理 | 供块需种子、空闲和单任务。grant 需同意、方向、签名、阶段、写队列及 epoch。stop、plain、saved、prefix 保留各自授权、计数与前缀校验 |
| ready / resync 及恢复 | 先核设备、命令预算，再核方向。接收完成再回 ack，已取消或失败回 cancel，传输或暂停先 suspend。接收端等待写队列后仅当前通道可报 checkpoint | 仅重连中收 checkpoint / resume。发送端核可用摘要和窗口，接收端核目标、位置和摘要，错向或校验失败终止 |
| 活跃任务 | pause / continue 需传输或暂停、未结束、状态变化且有预算。cancel / fail 可终止。发送端 pending 才收 accept / reject / busy，progress 单调且有检查点，finishing 才认 ack | 重复暂停不扣额，超额失败。无效进度和反向消息不推动状态 |
| 接收数据、end | 核方向、目标、协助许可、偏移、片长、暂停及在途窗口。序列化写盘和摘要，end 需完整位置且未结束。写完核大小摘要、commit 后 ack | 重连时丢旧数据，错误或写盘异常失败。退出后不以旧结果完成 |

D 后续各批均执行 `npm run check:tests`、`node_modules/.bin/tsc --noEmit`、改动 TS 的 Prettier、工作树与暂存差异检查。浏览器命令沿用 A 的本机参数。

## D1a · 入站预算 9fb7d78

独立 `ControlReader` 每条 Link 创建一次。保留原始长度上限、按包核房主、免扣清单和透支算法，抛错仍进入原角色的失败路径。

`npm test -- tests/rtc/control-reader.spec.ts tests/rtc/rtc-admission.spec.ts tests/rtc/rtc.spec.ts --grep 'control-reader|rtc-admission|authoritative control|manual SDP' --workers=2 --forbid-only` 7/7。新增 3 项固定时钟和封包测试，覆盖满额、透支、独立实例、动态身份、坏包及精确 64000 边界。原始控制洪峰和准入测试通过。

## D1b · 分派 34391db

Room 在同一同步入口依次处理时钟、换线、未准入、活跃路径、接任与房间控制。中继仍只通到成员分派。核对 `git diff -w`，原来的房主判断、当前实例判断及提前返回分别保留。新增 3 个来源测试先在 `9fb7d78` 上 3/3，拆分后另加正常成员的时钟正向对照。

`node tests/with-coturn.mjs tests/rtc/control-reader.spec.ts tests/rtc/control-dispatch.spec.ts tests/rtc/rtc-admission.spec.ts tests/rtc/rtc.spec.ts tests/rtc/path-ownership.spec.ts tests/rooms/host-transfer.spec.ts tests/rooms/transfer-policy.spec.ts tests/relay/peer-relay.spec.ts tests/rtc/rtc-turn.spec.ts tests/rtc/mesh-turn.spec.ts --grep 'control-reader|control-dispatch|rtc-admission|authoritative control|manual SDP|path-ownership|only guest takes over|leaving a manually|transfer-policy|B and C exchange|only the fallback round|roster updates cannot displace' --workers=1 --forbid-only` 24/24，另过 `npm run check:languages`。含当前与过期实例、来源冒用、主站与临时房交接隔离、错误路由、本机真实 TURN 回退升级和队友转发。

## D2a · 传输状态 f030c93

`fileControl.ts` 只按本地方向和阶段决定候选动作与屏障回复。设备、扣额、finishing、进度、读写、摘要和续传仍在任务所有者校验。早到的 end 保留失败出口，重连中的反向 checkpoint / resume 仍送原校验器拒绝。

新增错向请求耗尽 24 个额度后仍能取消的真实任务测试，改前 `34391db` 单跑 1/1。增加两个方向表测试，覆盖十种状态。改后 `npm test -- tests/files/file-control.spec.ts tests/files/file-transfers.spec.ts --workers=1 --forbid-only` 22/22，另过 `npm run check:languages`，含真实本地 WebRTC、OPFS 和跨 4 GiB 偏移。

## D2b · 传输入口 ce56117

FileCommand 只声明已检查的 ID，其余字段用 unknown 保留到原有消费点。协助组按组 ID 和同意的接收方匹配，普通传输按 peer 和 wire 匹配。offer、grant、协助进度和普通命令各有独立出口，不共享新状态。保留所有写队列及代次检查。

`npm test -- tests/files --workers=1 --forbid-only` 46/46，含新增 1024 / 4096 字符限制测试、多方协助、拒绝、撤销、OPFS 失败和共享。另过语言检查及 `node scripts/test-large-transfer.mjs --smoke`。本地 Chromium 两端 8,388,745 字节、513 帧，中途暂停 3 秒，下载与源文件 SHA-256 相等。静态复跑仍为 0 运行时环和 1 个含类型的 14 文件环。

## D3a · 业务接口 f19ff13

公共契约仅依赖 fileContract、screenContract、voiceQuality。FileRoom / ScreenRoom 分别只暴露对应操作、按需建链和所需状态字段。资源绑定、释放和通道能力保留在实现。原模块继续导出公开的类型和常量。核对迁移的常量和字段，contract.ts 与 fileControl.ts 经 Vite transformWithOxc 转出的 JS 分别与本批前逐字相同。

`npm test -- tests/files/file-control.spec.ts tests/files/sharing.spec.ts tests/media/screen-share.spec.ts tests/files/file-assist.spec.ts --workers=1 --forbid-only` 23/23，另过 `npm run check:languages`、`npm run build -- --outDir "$CHECK_DIR/d3a-dist"`。静态报告 `node scripts/architecture-report.mjs worktree 0610ce4` 在 156 个文件上运行时环为 0，含类型的一个强连通分量由 14 降至 5 个文件，剩余三个方向回引 Link。

## D3b · Link 类型 2342a4e

候选只需会话标识、PC、存活状态和三个可更新属性。时钟和诊断只读观察路径或发时钟消息，中继仅发帧。去除这些消费者对具体 Link 的类型回引，对象身份不变。

`npm test -- tests/network/connection-trace.spec.ts tests/network/probe-ice.spec.ts tests/rtc/rtc-candidates.spec.ts tests/relay/relay-switch.spec.ts tests/rtc/mesh-ice.spec.ts --workers=2 --forbid-only` 41/41。逐个文件用 Vite `transformWithOxc(source, file, {sourcemap:false})` 比较本批前后 .code，三个输出完全相同。`node scripts/architecture-report.mjs worktree 0610ce4` 检查 156 个文件，运行时及含类型的环均为零。

## D3c · 接任与游戏 b5a4ef5

租约仅使用入口、容量和成员 ID 等状态及发布、成员快照、主持交接方法。游戏桥只读玩家和阶段，收发及计数分开，适配器协调器没有桥计数或租约能力。四文件 Oxc JS 逐字一致，静态扫描两种环均 0。

`node tests/with-coturn.mjs tests/rooms/room-publication.spec.ts tests/rooms/saved-rooms.spec.ts tests/rtc/rtc-club.spec.ts tests/game/game-session.spec.ts tests/game/game-adapters.spec.ts tests/game/game-delivery.spec.ts tests/game/game-probe.spec.ts --grep 'room-publication|promotion and host handoff|after handoff a returning owner|game-session|game-adapters|game-delivery|game-probe' --workers=1 --forbid-only` 29/29，包括主持变更、原所有者返回后在新主持无法访问主站期间执行管理、授权迟到和八人适配器模拟。

## D3d · 页面调用面 03ad8fb

好友只使用文件能力，聊天、房间和邀请按实际动作组合，报告导出只读 diagnosticReport，游戏状态只读成员、本人、主持和阶段。所有类型边界均为静态约束，无运行时隔离或认证规则变化。

首次类型检查发现邀请确认流程还读取 answerDeadline 和 progress。核对使用点并将两个无关字段替换为实际字段，复跑两套类型、语言和格式通过。Vite `transformWithOxc` 比较 11 个文件，JS 全部逐字相同。两类环均为 0。`npm test -- tests/ui/client.spec.ts tests/ui/link-status.spec.ts tests/ui/player-review.spec.ts tests/rooms/room-channels.spec.ts tests/invites/guest-first.spec.ts tests/files/sharing.spec.ts --grep 'diagnostic exports|link-status|profiles use eight-digit IDs|switching room views|manual internet invitation|chat, accept|screen controls' --workers=2 --forbid-only` 9/9。
