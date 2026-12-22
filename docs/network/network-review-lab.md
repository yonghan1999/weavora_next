# 织界网络评审：隔离实验与复跑记录

2026-12-18 · [main d3bff90](https://github.com/yonghan1999/weavora_next/tree/d3bff90f9f9c41eaab29249c6a5022a9d2775ffe) · 对应[《织界网络架构与八人房稳定性优化实施方案》](network-stability-plan.md)。只记录本轮观察，不是发布验收。**在一种可重复的入站规则下交换房主即可改变成败；改变准入映射又能反转速度优势。** 没有现场双端日志，不能把这个模型当作玩家现场的 NAT 诊断。

## 1. 证据边界和回归基线

- Windows x64 单机，Node 24.20.0、Go 1.26.12、Playwright 1.66.0、Chromium 160.0.8195.19。核对时本地 `HEAD`、`origin/main`、远端 `main` 一致。[上游 Actions #33](https://github.com/yonghan1999/weavora_next/actions/runs/50111051336) 该提交成功，15 分 51 秒；不包含未提交的研究脚本。本机测试类型、语言检查、构建、带内嵌浏览器的 Go 测试和 vet 通过。构建有大块产物及 `use client` 警告。
- Playwright 专项 145 项：**126 通过、19 跳过、0 失败**，约 6.3 分钟。跳过项依赖隔离 Rust 主站或真实 coturn，本机无可用 WSL 发行版或该套环境。不是全量，也不是上次交接的 397 项。当前 [热点恢复](../../tests/network/hotspot.spec.ts)、[队友代转](../../tests/relay/peer-relay.spec.ts)及[网络交接](../../tests/network/network-handover.spec.ts)包含短暂断流、持续劣化、助手退出、两助手变一助手、主持恢复等场景，有模拟事件和应用级注入；**未**验证方案中尚不存在的通用主备事务。
- 上一工作区的 `nat-connectivity.md`、`relay-first-feasibility.md`、`eight-player-traffic.md`、`voice-resilience.md`、`traffic-lab.html`、`voice-lab.html` 和同名方案旧稿不在本次检出中。本次按代码、现有测试和新对照重建研究记录；正式双端诊断导出仍在设计阶段。现有音频实现见 [audio.ts](../../src/media/audio.ts)、[音频处理器](../../public/voice-processor.js)和[队友编解码](../../src/relay/relayVoice.ts)，没有 `src/voice.ts`。
- 下文均为**单机真实浏览器栈 + 受控回环网关**或**离线编解码**。未登录生产、未访问生产中转、未安装驱动；没有真实运营商、八台 Windows、Wintun、游戏进程、WebView2 后台、耳麦与声学口到耳结果。模拟包止于网页回调，不等于虚拟网卡或游戏确认。

### 复跑入口

从仓库根目录用 PowerShell 执行。干净检出先按锁文件 `npm ci`、`npx playwright install chromium`，准备 Go 依赖；下列实验无需部署。项目内 `release/dev/activate.ps1` 如存在只是本机便捷设置，不是先决条件。确保端口空闲，输出目录为本次独用，避免覆盖他人测试结果。

```powershell
$env:GOTOOLCHAIN = "go1.26.12"
npm run check:tests
npm run check:languages
npm run build
$env:WEAVORA_BROWSER_TEST = "1"
go test -count=1 ./...
go vet ./...
$env:WEAVORA_TEST_PORT = "5286"
npm test -- --output="test-results/review-d3bff90" --workers=2 --reporter=dot `
  "wan.spec.ts" "hotspot.spec.ts" "join-race.spec.ts" "join-speed.spec.ts" `
  "parallel-mesh.spec.ts" "mesh-ice.spec.ts" "rtc-candidates.spec.ts" "rtc-turn.spec.ts" `
  "game-probe.spec.ts" "peer-relay.spec.ts" "relay-(voice|policy|crypto|bridge|switch).spec.ts" `
  "voice(-bitrate)?.spec.ts" "transfer-policy.spec.ts" "network-handover.spec.ts"
```

研究模式逐条、单独运行；不要和构建或压力测试并跑。脚本独立于正式应用、构建和 CI：

```powershell
node "docs/labs/paths.mjs" roles
node "docs/labs/paths.mjs" rebind
node "docs/labs/pressure.mjs"
node "docs/labs/paths.mjs" copies
node "docs/labs/paths.mjs" shared
node "docs/labs/paths.mjs" mesh
```

[paths.mjs](../labs/paths.mjs) 临时编译当前 [Go 信令](../../cmd/signald/README.md)，本机 Vite、WS 及虚拟 STUN 使用回环。每位玩家独立浏览器进程，每个场景新上下文、设备密钥、房间、网关。[wanFixture](../../tests/fixtures/wanFixture.ts) 在签名消息中使用测试别名，交给原生 ICE 前映回本机，不用真实玩家地址或第三方节点。`roles` 退出 0 只表示观察成功结束，**可以包含预期连接失败**。保留 stdout 中各组数值和终态，不保存原始报文、栈、地址、SDP、密钥、聊天、真实录音、视频或 HAR。原始聚合 JSONL、构建和合成样本仅留在本机忽略目录，不是阅读本报告的依赖。

`joined.ms` 从访客调用 `joinLink` 前到离开 `joining`，成功为有效欢迎，失败列出关闭时间。`linksMs` 从 Node 发起最后一批到所有目标成员已连、各端连接 active 且游戏通道 open。`gameMs` 从同一起点至各方向收到第一个 180 B 模拟包，含轮询和游戏开关同步；没有业务回执，**不是方案的 `T可玩`**。不同计时器不可直接相减当作协议开销。研究脚本逐批加强断言、隔离浏览器后台流量和模拟设备设置，以下注明有效批次；小样本报实测范围，不给公网成功率。

## 2. 互换房主：受控失效与反事实

A 固定 IPv4，B 固定双栈（单栈对照除外），两端都要主动发检查，使用 Go 会合、不提供 TURN。只限制 **A→B 能进入的 B 侧 IPv4 映射**。映射按各本机 socket 首次到达 STUN 的次序从 1 编号，既不是端口号、协商轮次，也不能据此给真实 NAT 分类。只允许第 2 个为 `blockMappings=1, blockFrom=2`，只允许第 3 个为 `2,3`；未获放行的映射仍可发起检查。没有双方共同的 v6 路径。

四批有效观察 16 + 18 + 22 + 22 = **78 次**。前四组每批按 A/B/B/A，第三映射组仅后两批，干预组第 2–4 批各两次 B 建房。表内为「成功次数；欢迎 / 双向首包」毫秒；失败保留分母。当前脚本运行一次产生末批的 22 次观察。

| B 侧条件 | A 建房 | B 建房 | B 侧网关依次看到的动作（A 建 / B 建） |
| --- | --- | --- | --- |
| 常规 | 8/8；232–373 / 244–413 | 8/8；221–261 / 237–278 | 通 / 通、收 |
| 仅禁第 1 个 | 8/8；790–821 / 804–841 | 8/8；880–1556 / 892–1611 | 查、通 / 查、收、通 |
| B 也为 IPv4，仅第 2 个 | 8/8；569–650 / 582–686 | 8/8；561–593 / 579–606 | 查、通 / 查、通 |
| **双栈，仅第 2 个** | **8/8；784–884 / 798–942** | **0/8；18100–18972 后关闭** | 查、通 / 查、收、查、查 |
| 双栈，仅第 3 个 | 4/4；6088–6263 / 6103–6345 | 4/4；878–985 / 894–1024 | 查、查、通 / 查、收、通 |
| 双栈，仅第 2 个，干预 B 房主的辅助 PC | 未干预，不另重复 | **6/6；929–1281 / 941–1321** | — / 查、通 |

- `查/check` 是有外发检查、未记转出的 DTLS 记录；`收/gather` 是 STUN 建了映射但没见发给该对端的检查；`通/data` 是有转出记录，应用成功由双向收包另证。成功时原房主不变、双方各剩 1 个 PC；失败时双方均为 0，三轮协商都出现；夹具异常计数均为 0。这只覆盖夹具检查的范围。禁首组中一次较慢与内存压力同时出现，保留异常，不据此归因。
- [双族额外 offer](../../src/rtc/rtcLink.ts#L243) 的 PC 默认也查 IPv4 STUN，描述只保留 v6，A 没有对应 v6 应答后[关闭辅助 PC](../../src/rtc/rtcLink.ts#L315)。B 首发比 B 应答多占了一个不发 v4 检查的入口。**只在测试页**用 `addInitScript` 把 B 房主第 2 个 PC 的查询列表限制为本机 v6 STUN，保留额外 PC、签名、计时和过滤规则。末两批额外核实首轮签名内有独立 v6 描述和不同 ICE ufrag，只记布尔值。该干预不是建议按 PC 创建序号修改产品，也不证明在所有网卡上都能控制原生 socket。
- `rounds` 是看过的协商而非赢家。第 4 批直接核实两端当前 `Link.round` 一致：常规第 1 轮，A 建且仅第 3 个映射第 3 轮，其余成功第 2 轮。**不能推断某一方永远更适合建房**。未在旧版本做同矩阵，不认定此次提交引入回归。下一步同一变量做真实双端 ABBA/BAAB，另测 v6-only、晚到、黑洞、协商重连和真实 TURN，先不改变所有等待值。

## 3. 连通后的变化与单向弱网

**映射重绑**（`rebind`，仅计同步设置接收器并去重后的一组 A/B/B/A，共 4 次）：首包成功后，B 旧 STUN 映射对 A 封闭，B 发往 A 的 UDP 改用额外回环源 socket；只有 B 先联系 A，才允许来自 A 当前 socket 的返回。模拟目的相关映射和过滤变化，不触发 OS 通知或人工重协商。双向各 120 个 180 B 包，间隔约 100 ms，另等 300 ms 收尾。

- 4/4 中，A 选中的远端为 `prflx` 且命中替代端口，B 仍为 `srflx`，旧入口阻断 20–24 个 UDP 报文。成员、虚拟地址、应用 `Link` 对象不变，末尾各 1 个 PC。A 四次各收到 119/120，B 三次 119/120、一次 118/120；去重前后一致。首次接收距各端本地发送循环开始 102–205 ms，之后最大相邻间隔 104–116 ms，不含首次等待。
- 本例有可用回程；不代表完全换网、两端同时重绑、重新授权或应用层主备切换。结论是要记录**同一 PC 选中对变化**及实际业务中断，不要一有网络事件就立即拆旧路。

**单向整形**：[pressure.mjs](../labs/pressure.mjs) 两个浏览器手动签名连接，无 Go/WS，双向默认档合成 Opus。A→B 全部转发 UDP 载荷一起整形，含音频、游戏、ICE，反向不整形。游戏发送 250 次，每 20 ms 目标 180 B，另等 1 s；六种条件顺序和逆序各一次，共 12 个完整窗口。完整运行写入 `release/dev/review-d3bff90/pressure-时间戳.jsonl`。Node 对每端取 9 次中最短的桥接 RTT 估时钟偏移，本批所用 RTT 最大 1.19 ms，不能消除调度误差。单向 P95 只含已送达的 `room.game` 至 B 回调，用最近秩；未收率为 `1 − 唯一序号数 / 250`，含所有层损失。单位 ms，表中为两次结果范围。

| 单向条件 | 已收单向 P95 | 收包间隔 P95 | 最大收包间隔 | 应用未收 | 断流结束到收到结束后发的新包 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 不干预 | 1.2–3.1 | 21.4–22.1 | 22.7–57.3 | 0 | — |
| 固定 +60 ms | 69.5–71.1 | 27.2–30.7 | 35.1–88.5 | 0 | — |
| 60 ±30 ms | 97.0–100.9 | 43.6–47.4 | 64.2–116.3 | 0 | — |
| 192 kbps，FIFO 200 ms | 195.8–197.6 | 39.1–40.6 | 90.9–139.9 | 3.2%–6.0% | — |
| 连断 150 ms | 1.3–1.4 | 21.4–21.7 | 180.5–180.7 | 3.2% | 12.2–12.5 |
| 连断 500 ms | 1.1–1.2 | 21.4 | 520.2–521.0 | 10% | 2.7–3.2 |

抖动依 UDP 顺序重复 `30 × [0, −1, 0.5, 1, −0.5]`，不是随机公网模型。队列含服务时间、超限尾丢；断流从整形后 2 s 开始。窄带无文件时音频掩蔽已达 10.26%–10.58%。**半秒断流反而有很低的已收 P95**，因为期间的包没有进入分位数。最长空洞、分母和恢复后首个新包必须并列；这里没有可替代路径，恢复耗时不能记作切换耗时。

<a id="copies"></a>

## 4. 同一 SRTP 流的副本：有到达不等于有播放

`copies` 和 `shared` 各自用全新两端会话。合成单音，预热 1.5 s，锁定 B 接收的麦克风 Opus SSRC 与负载类型，排除 RTCP、按序号排除重传，本组匹配的重传均为 0。只在回环网关操作 A→B 的 400 个目标原包，延迟模式对**全部 400 个包**安排一份副本，最后等 300 ms，每窗约 8.3 s。旧试跑未锁定目标流，不合并。下表每格按正序、逆序两次分别报告，不是区间或平均数。

- `copies`：每 100 个原包丢零基第 40–44 个，共 20 个；副本不另加损失。`shared`：每 2 s 的 800–900 ms 内按**实际发送时刻**丢弃目标流的原包和副本，模拟共同故障，不固定丢包数。只处理该媒体流，不是切断整个 UDP 网络。
- 取同一接收流增量，掩蔽率 `ΔconcealedSamples / ΔtotalSamplesReceived`，分母含掩蔽；平均缓冲 `1000 × ΔjitterBufferDelay / ΔjitterBufferEmittedCount`，单位 ms。`ΔpacketsLost` 是浏览器统计，非网关丢弃总数。

| 条件 | 掩蔽率 % | 平均缓冲 ms | ΔpacketsLost |
| --- | ---: | ---: | ---: |
| 无故障，无副本 | 0.933 / 4.199 | 114.4 / 368.8 | 0 / 0 |
| 五连丢，无副本 | 4.959 / 5.031 | 88.1 / 96.9 | 20 / 20 |
| 五连丢，理想副本 +15 ms | 0.865 / 0.771 | 120.2 / 115.3 | 0 / 0 |
| 五连丢，理想副本 +90 ms | 0.642 / 0.640 | 110.7 / 127.8 | 0 / 0 |
| 共同窗口，无副本 | 6.452 / 4.622 | 110.8 / 74.3 | 22 / 20 |
| 共同窗口，副本 +15 ms | 3.695 / 3.572 | 72.5 / 71.3 | 17 / 16 |
| 共同窗口，副本 +90 ms | 1.031 / 0.515 | 112.8 / 107.2 | 1 / 0 |

共同窗口下 +15 ms 两次分别丢 20/20 个原包、21/21 个副本；+90 ms 分别丢 20/20 个原包、20/18 个副本。延迟会改变与窗口的重叠，较晚的副本可能错开故障，也可能赶不上播放。无故障也有高掩蔽和 368.8 ms 缓冲异常，不能排除单机调度和播放时基影响，不删除该点或据此排序方案。

旧记录对应三组为 4.598%/4.666%、0/0、0.713%/0，本轮未重复出同样的绝对值。这里两份包属于**同一 SRTP 会话、同一网关**，没有交给另一个 PC，未增加真实第二条上行，也没验证不同 SSRC、跨路同步、真人辨词或口到耳延迟。只支持「看播放统计而非只看收包」和「要单测共同故障」，不支持默认双发或刻意把报点推迟 90 ms。

## 5. Opus：分开量带内冗余机会和真实离线解码

[opus-lbrr.py](../labs/opus-lbrr.py) 用 Chromium WebCodecs 独立重建 [relayVoice 编码设置](../../src/relay/relayVoice.ts#L87)，不打开麦克风、应用或真实信令。固定合成人声 PCM16、48 kHz 单声道、56 kbps CBR、20 ms；输入 320 帧各 960 样本，`flush` 后 321 包，均 140 B。用 [libopus 1.5.2](https://github.com/xiph/opus/tree/v1.5.2) 的 `opus_packet_has_lbrr` 判断冗余，**不是**在测 Chromium 自带原生 WebRTC 接收器的策略。

为使掩码不挑语音段，遍历每 20 包丢 1 个的 20 种相位及每 100 包连丢 5 个的 100 种相位。计分时排除没有后继的最后一包；只有下一包未丢且含 LBRR 才记机会，假定及时。每个掩码、每种策略用新解码器，丢槽对照 `opus_decode(NULL)` 的 PLC；实验组有后继时先 `opus_decode(next, decode_fec=1)` 补前帧，再在同一解码器正常解后继，缺后继时 PLC。仅在丢失槽对照**同一编码流无丢解码**计算 PCM16 逐样本平均绝对误差（MAE）。

| 编码设置 | 含 LBRR | 孤立机会 | 五连机会 | 孤立 MAE：PLC → 尝试 FEC | 五连 MAE：PLC → 尝试 FEC |
| --- | ---: | ---: | ---: | ---: | ---: |
| 现版默认参数 | 0/321 | 0/320 | 0/1600 | 1018.10 → 1018.10 | 1128.47 → 1128.47 |
| `useinbandfec=true, packetlossperc=10` | 227/321 | 227/320，70.94% | 227/1600，14.19% | 829.21 → 153.91 | 1001.71 → 967.03 |

旧实验的 278/321、92.67% 和 18.53% 没有同一 PCM 及掩码可供核对，**未数值复现**。本轮验证的是同样的方向：后继及时到达时孤立丢失收益明显大于五连丢。跨行码流不同，不能用两行 MAE 判定整体音质；MAE 不是听感、恢复率或在线延迟。WebCodecs `AudioDecoder` 没有显式 `decode_fec`，本次外部库离线验证不等于产品已启用。在线还需验证时钟、等待期限、CPU、供应链与真人盲听。

### 复跑材料（仅本机研究目录）

仅加载自己核验、构建的同架构库。原测试用 VS 2022、CMake 3.31.6；[上游 v1.5.2 源码归档](https://codeload.github.com/xiph/opus/zip/refs/tags/v1.5.2)当次 ZIP SHA-256 为 `C26F6200778C844CF5211F0D2DBAAFADCE3F20E9E8EFE7495E01AAA9987C5B13`。以下假设已在研究目录解压到 `opus-1.5.2`。用 Windows PowerShell 及已安装的指定系统声线生成固定的合成测试材料，不用聊天或用户录音。不同引擎或版本须重新标注，前 6.4 s PCM SHA-256 为 `a154983c9246fcc8000c9e8cacc410b94c1ebcc3d300c0d354869f1d92bea7d4`。

```powershell
$lab = "release/dev/review-d3bff90"
cmake -S "$lab/opus-1.5.2" -B "$lab/build" -G "Visual Studio 17 2022" -A x64 -DOPUS_BUILD_SHARED_LIBRARY=ON
cmake --build "$lab/build" --config Release --target opus
Add-Type -AssemblyName System.Speech
$s = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $s.SelectVoice("Microsoft Huihui Desktop")
  $fmt = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(48000,
    [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,
    [System.Speech.AudioFormat.AudioChannel]::Mono)
  $s.SetOutputToWaveFile([IO.Path]::GetFullPath("$lab/tone.wav"), $fmt)
  $s.Speak("注意左边，先不要过桥，二号队友掩护我。前方有两个人，我们走右边，换位之后一起往山顶出发。现在开始检查语音是否清楚。")
} finally { $s.Dispose() }
python -B "docs/labs/opus-lbrr.py" "$lab/tone.wav" "$lab/build/Release/opus.dll"
```

## 6. 八人回环：短时可跑，不是稳定性结论

8 个独立 Chromium，IPv4 回环，先房主和 5 人逐个入房，再 2 人并发。仅计两次完成全部阶段的运行（批次 6、8）。**中间批次 7 已完成前两档，但共享启动未完成，原因未定位，不是连续成功。** 早期调试有接收清零不同步、SVG 页面媒体元素、内存压力和文件验证问题；旧口径或缺少最终汇总的批次不与完整批次拼接，不把调试期包差额归为公网丢失。正式验收必须固定版本后从第一次开始计入所有失败。

| 完整运行 | 最后两人欢迎 ms | 全连 ms | 56 方向首个模拟包 ms | 最终状态 |
| --- | ---: | ---: | ---: | --- |
| 6 | 348 / 316 | 616 | 656 | 原房主；各 7 个 PC；夹具异常 0 |
| 8 | 354 / 342 | 740 | 793 | 原房主；各 7 个 PC；夹具异常 0 |

同房固定次序 `max → auto → auto-mixed`。每档同步清空接收数组、包内标记档次和序号；56 方向各发 250 个 180 B 包，循环等待约 20 ms，另等 350 ms 收尾，并不保证精确 50 包/s。各完整档次均收到 **14,000/14,000 个唯一包**，每方向 250 个，实际收到总数与去重后相同；56 路合成麦克风均有 Opus 增量。以下每格按第 6 / 8 批列示。

| 档次与负载 | 采样 ms | 合计接收音频 kbps | 掩蔽 % | 浏览器 CPU 核当量 | 私有提交 MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| 默认 `max` + 游戏 | 5689 / 5707 | 14430 / 14529 | 1.312 / 0.516 | 3.08 / 2.94 | 1243 / 1245 |
| `auto` + 游戏 | 5700 / 5888 | 3610 / 3604 | 0.029 / 0.025 | 3.82 / 3.48 | 1435 / 1433 |
| `auto-mixed` + 游戏 + 共享 + 文件 | 5702 / 5714 | 3609 / 3611 | 0.165 / 0.079 | 4.31 / 4.63 | 1654 / 1648 |

- **混载是自动档**。房主用合成画布 480p15 给 7 人，不含系统声音。各观众解码帧增量分别为 59–80、18–50。第 8 批最低 18 帧，说明即使收齐模拟游戏包也不能宣称画面流畅。1→1 传 2 MiB 确定内容，在接收者最后一个模拟游戏包发出前已有 1,128,426 / 457,912 B 文件进度，窗口结束时尚在传，随后均完成并逐字节核对 OPFS 底层文件。没有试七人同时收同文件。
- 码率为各麦克风 `8 × ΔbytesReceived / Δtimestamp(ms)` 再相加，不是含开销的 NIC 速率；掩蔽按总样本加权。CPU 为八个浏览器进程树 CDP CPU 秒增量 / 窗口秒，不含 Node 网关及 Go；私有提交为 Windows 进程合计阶段采样，混载在文件校验后取值，非 RSS、峰值或每用户占用。次序固定且窗口短，不能据此声称某种码率更省 CPU 或存在泄漏。
- **下一轮判据**：启动失败分解为采集、发布、订阅和首帧；保留全部失败分母。补纯游戏及默认档混载、每方向及时率和 P95/P99、真实窄上行、系统声、多人文件与独立八机长稳。按[方案第 12 节](network-stability-plan.md#acceptance)执行，不用这两次回环结果代替放行。
