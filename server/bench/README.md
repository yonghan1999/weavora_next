# 信令资源测试

用相同的信令数据比较 Go 与 Rust 的本地明文 WebSocket 进程，再单独测量 Rust 发布包和 Caddy 的 HTTPS/WSS 开销。工具仅向自己启动的回环进程发起连接。长时间测试使用同一个进程反复建房，覆盖两分钟房主恢复期结束后的房间回收。

## 1.3.0 交付候选

在 Linux 6.18.64 x86-64 上用 Go 1.26.12、Rust 1.100.1 和 Caddy 2.11.9 复测。使用本次 Linux AMD64 包的静态可执行文件。每组 3 轮，分别在 128 个房间完成 384 次信令往返，表中为各阶段常驻内存中位数，单位 MiB。每次采样前等待 500 毫秒。只有信令进程和反向代理参与，未开启账号、房间数据库或中转。

| 进程 | 空载 | 512 条连接 | 交换后仍在线 | 断开后 |
| --- | ---: | ---: | ---: | ---: |
| Go · 明文对照 | 7.31 | 23.66 | 35.42 | 35.43 |
| Rust · 明文 | 2.30 | 5.52 | 10.88 | 2.58 |
| Rust · 加密入口的后端 | 2.22 | 5.54 | 10.89 | 2.62 |
| Caddy · 加密入口 | 46.23 | 97.35 | 99.67 | 99.67 |

[明文对照](paired-1.3.0.csv)中，Rust 在信令交换后少占用约 69.3% 常驻内存。[加密入口](tls-1.3.0.csv)的内存主要用于反向代理。两类测试中每个进程的文件描述符数在断开后都回到初始值。以上是本地信令负载，不能据此估计主站的在线账号上限和视频中转成本。

同一静态服务进程另做[一小时建房和退出](soak-1.3.0.csv)。3,600.004 秒内创建 2,880 个房间，建立 11,520 条连接，校验 8,640 次往返。61 次采样的文件描述符均为 10。初始 RSS 为 2,312 KiB，最大采样值 2,604 KiB，最后为 2,596 KiB。最后 30 次采样在 2,584 至 2,604 KiB 之间，累计 CPU 时间为 13.57 秒。这些数字在断开后采集，不包含连接活跃时的峰值。测试包中的可执行文件 SHA-256 为 `c05bf5d4e22c61822fef352fb316588c8b710d0d4a901bf587d08c9d35df38c8`。

## 1.2.0 普通信令回归

沿用下方 WSS 测试方法，用 AMD64 musl 包和 Caddy 2.11.9 做 3 轮，128 个房主、384 个访客每轮完成一轮信令，[原始数据](tls-1.2.0.csv)共 1,152 次往返。交换后 RSS 中位数为后端 10.14 MiB 和代理 98.68 MiB，全部断开后分别为 1.85 和 98.69 MiB。该负载没有开启注册中心和号码连接，不能用于推算整个官方中心的资源上限。

## 1.1.0 测试结果

Linux x86-64，Go 1.26.12，Rust 1.100.1，Caddy 2.11.9。每种配置各 6 轮，共建立 9216 条连接，验证 6912 次信令往返。连接失败、超时和内容校验错误均为 0。每个进程的打开文件数在断开所有连接后均恢复到空载值。

| 配置 | 空载 RSS | 128 个房主 | 512 条连接 | 交换信令后 | 访客退出后 | 全部断开后 | 累计 CPU 秒 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Go 明文 | 7.25 | 11.60 | 23.61 | 34.99 | 35.00 | 35.02 | 0.525 |
| Rust glibc 明文 | 2.17 | 2.92 | 4.97 | 10.72 | 7.61 | 5.32 | 0.180 |
| WSS 后端 Rust musl | 1.32 | 2.16 | 4.51 | 9.87 | 4.13 | 1.58 | 0.365 |
| WSS 代理 Caddy | 46.25 | 58.83 | 98.30 | 101.26 | 101.27 | 101.27 | 2.355 |

数值取各进程的中位数，RSS 单位为 MiB，累计 CPU 时间取最后一次采样，测试机每秒 100 个时钟滴答。明文结果中，完成信令交换时 Rust 比 Go 少占用 69.4% 常驻内存。WSS 的大部分常驻内存由 Caddy 使用，断开 700 毫秒后的代理 RSS 仍有 101.27 MiB。规划整机容量时还需预留代理、操作系统和套接字缓冲区的空间。

原始记录见 [明文对照](results.csv) 和 [WSS 服务及代理](tls.csv)。这些本地数据反映的是同机短时负载表现，不能据此估算公网吞吐量。

## 一小时建房与退出测试

[逐分钟记录](soak.csv)覆盖同一个 Rust 进程连续运行的 3600.001 秒。共创建 2880 个房间，建立 11520 条连接，校验 8640 次信令往返与访客退出通知。没有连接失败、超时或数据错误。

- 每分钟采样一次，含初始值共 61 次。每次都在房主和访客断开后读取进程状态。文件描述符始终为 10，累计 CPU 时间为 7.18 秒。
- 初始 RSS 为 1340 KiB，最高采样值为 1496 KiB，结束时为 1368 KiB。后 30 分钟在 1364 至 1432 KiB 之间，未见持续增长。这些快照不包含每个房间连接活跃期间的瞬时峰值。

测试机使用 Linux 6.18.64 x86-64，服务以 Rust 1.100.1 发布配置静态链接 musl，Tokio 使用 2 个工作线程。客户端与服务端通过本机回环 WebSocket 通信，保留默认限额，不经过 Caddy。此项只覆盖信令进程的建房和回收，未测量代理的长期资源使用。

测试二进制 SHA-256 为 `057e72dabc244179daff6ede3b2d6f3f27df020ad08f980ea0b22e99ff9b2302`。构建后邀请页调整了唤起时机，交付包中的服务端二进制哈希随之变化。已比对 `src/main.rs`、`src/hub.rs`、`Cargo.toml` 和 `Cargo.lock`，信令实现及依赖与提交 `f3d5cdd` 一致。本项测试没有访问邀请页。

## 复现方法

在 Linux x86-64 的项目根目录执行。需要 Rust stable、Go 1.26、Python 3、OpenSSL、Caddy 2、GNU ar 和 Zig 0.14.1。工具读取子进程的 `/proc/<pid>/smaps_rollup`、`status`、`stat`、`fd`。每个进程建议允许至少 2048 个打开的文件描述符，Caddy 每条代理连接需要至少两个套接字。

```sh
set -eu
out="$(mktemp -d)"
echo "$out"
export GOMAXPROCS=2
go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$out/go-signald" ./cmd/signald
go -C server/bench build -buildvcs=false -o "$out/bench" .
rustup target add x86_64-unknown-linux-musl
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CC_x86_64_unknown_linux_musl="$PWD/scripts/musl-cc.sh"
export AR_x86_64_unknown_linux_musl=ar
cargo build --locked --release --manifest-path server/Cargo.toml --target-dir "$out/target" --target x86_64-unknown-linux-musl
static="$out/target/x86_64-unknown-linux-musl/release/weavora-signald"
"$out/bench" -rounds 3 -settle 500ms "$out/go-signald" "$static" > "$out/results.csv"
"$out/bench" -rounds 3 -settle 500ms -caddy "$(command -v caddy)" "$static" > "$out/tls.csv"
python3 server/bench/summary.py "$out/results.csv" "$out/tls.csv"
"$out/bench" -soak 1h "$static" > "$out/soak.csv"
python3 server/bench/summary.py "$out/soak.csv"
```

每轮启动新进程。明文测试的奇数轮先运行 Go，偶数轮先运行 Rust。TLS 测试使用静态链接的 musl 版本，配套 Caddy 在随机回环端口终止 TLS，覆盖转发来源地址。工具生成临时自签证书，只有本次负载客户端信任它，全程校验证书及地址。测试结束后删除临时密钥。本次明文与 TLS 后端使用同一可执行文件。1.1.0 的明文 Rust 对照使用 glibc 构建。

## 负载与指标

使用 16 个本地回环来源，每个来源建立 32 条 WebSocket 连接。服务端保留正常限流。客户端进程使用固定种子的合成 Base64URL 数据，每个方向的 `data` 字段长 6144 字节，分三批，每批 128 个房间。工具核验每次往返的访客 ID、完整数据内容及退出通知。每轮共 4.5 MiB 有效载荷，未重复计入转发副本或协议开销。

| CSV 阶段 | 房主 | 访客 | 测量时点 |
| --- | ---: | ---: | --- |
| `idle` | 0 | 0 | 健康检查已返回 HTTP 204 |
| `hosts` | 128 | 0 | 128 个房间均建好 |
| `connected` | 128 | 384 | 每房间 3 个访客，累计 512 条连接 |
| `exchanged` | 128 | 384 | 384 个访客各完成一次信令往返，所有连接仍保留 |
| `after_guests` | 128 | 0 | 房主已逐一确认所有访客退出 |
| `disconnected` | 0 | 0 | 全部房主也已退出，服务端仍短暂保留房主恢复凭据 |

每阶段完成后默认等待 700 毫秒取样，可用 `-settle` 修改。连接失败、超时或数据不匹配均会中止测试。只采纳退出码为 0 且行数完整的测试，每轮每对进程应有 12 行数据。

- `rss_kib` 为进程常驻内存，`pss_kib` 按比例计入共享页，`private_kib` 统计私有页，`vmhwm_kib` 是内核报告的进程累计近似峰值。后者与 `smaps_rollup` 快照采样方式不同。
- `open_fds` 为打开的文件描述符数量。`cpu_ticks` 为进程累计的用户态和内核态时间。除以测试机的 `getconf CLK_TCK` 转为 CPU 秒。跨机器汇总时可用环境变量 `CLK_TCK` 指定原值。
- `elapsed_s` 为健康检查后至采样的实际经过时间。资源统计不含内核套接字缓冲区、负载客户端和其他系统开销。访客退出后的单次内存快照可能受分配器缓存及垃圾回收时机影响。

长时间测试每 1.25 秒创建一个新房间，3 个访客依次加入、交换信令、退出，最后房主断开。记录初始、每 48 个房间和结束时的累计计数及资源。它验证持续建房清理，不模拟 512 条连接长时间同时在线。
