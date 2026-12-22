# 织界 1.2.0 验收记录

本次使用隔离的 Linux 环境、本地可信临时 CA、Caddy 和两个 Rust 实例验证。测试客户端将固定地址仅在网络传输层映射到回环 IP 及测试端口，保留证书和 IP SAN 校验。使用真实 Chromium WebRTC 和加密握手，公网候选、部分 NAT 条件、桌面事件与 Wintun 由测试环境模拟。

## 本地验证

| 项目 | 结果与复现入口 |
| --- | --- |
| 构建与基础回归 | 前端构建、Rust 格式和 Clippy 检查、10 项 Rust 单测、Go 竞态检测和嵌入式前端测试通过。Chromium 首轮全量回归修复了手动邀请返回错误标签页的问题，复跑 83 项通过。最后补充仅本地隔离、临时静音和节点撤销提示检查。完整测试数量以该提交的 [Actions 记录](https://github.com/yonghan1999/weavora_next/actions/workflows/windows.yml)为准。 |
| 固定 IP 与多节点 | [TLS 联调](../../server/check/https.mjs)实测全新用户免填地址、九位号申请、双方校验、取消、拒绝、错密、批准、撤销与旧号失效。第二台 Rust 服务申请并获批，队友按房主节点入房，原偏好保持。中心关闭后已有聊天继续，新用户通过完整 WSS 邀请加入，麦克风与游戏联机保持关闭。 |
| 降级与兼容 | [目录测试](../../tests/network/directory.spec.ts)覆盖自动选择、初次发布失败回退官方、已建房间不迁移和手选节点失效。[跨网测试](../../tests/network/wan.spec.ts)覆盖 IPv4 与双栈轮流建房、IPv6 优先和 IPv4 回退、换向与超时。保留 WV1、旧短码、完整邀请及 HTTPS 链接。 |
| 授权与隐私 | [浏览器加密测试](../../tests/invites/room-number-crypto.spec.ts)使用真实 Web Crypto、模拟 WebSocket，篡改密文、密钥或目标节点时拒绝入房。联调检查代理访问日志与信令帧，未发现所测的明文邀请凭据、房间密码、心跳令牌和候选内容。 |
| 注册中心 | [注册与持久化](../../server/check/registry.mjs)和[房间号协议](../../server/check/numbers.mjs)在 AMD64 原生及 ARM64 QEMU 上通过。实等 60 秒确认访客超时，90 秒未发心跳的第三方节点离线。撤销后旧令牌不可用，重批同地址不会继承旧申请。 |
| 无 Docker 部署 | 本地测试 IP SAN 证书、无 SNI、双 WebSocket 路径、注册脚本的真实 HTTPS 申请与心跳、证书替换和 Caddy 强制重载。示例用临时路径、回环地址和非生产端口。未申请公网证书，未在生产主机运行 systemd。 |
| 负载 | 普通信令接入 512 条连接，第 513 条被拒，超时释放后容量恢复。三轮 WSS 交换后 RSS 中位数为 Rust 10.14 MiB、Caddy 98.68 MiB，见[原始数据](../../server/bench/tls-1.2.0.csv)。没有同时施加号码服务和目录负载。 |

## 复现关键检查

在仓库根目录按[开发说明](../../README.md#开发与验证)准备 Go、Node、Rust、Chromium 和 HTTPS 联调依赖。默认构建输出目录示例如下。

```sh
npm ci
npm run build
cargo test --locked --manifest-path server/Cargo.toml
cargo build --locked --release --manifest-path server/Cargo.toml
bin=server/target/release/weavora-signald
WEAVORA_SIGNAL_BIN="$bin" npm test
WEAVORA_BROWSER_TEST=1 go test -race -count=1 ./...
node server/check/registry.mjs "$bin"
WEAVORA_NUMBER_TIMERS=1 node server/check/numbers.mjs "$bin"
node server/check/https.mjs "$bin" "$(command -v caddy)"
```

## 待公网和真机验证

1. 按[固定 IP 部署指南](../../server/README.md#固定-ip-部署中心)在拥有该地址的服务器上部署，核对外网 IPv4 可达、受信任证书、自动续期和来源限流。内置地址本身不代表服务可用。
2. 两地 Windows 电脑先由 IPv4 单栈方建房，再交换房主。使用九位号、链接和完整邀请分别入房，测试核对不符时拒绝、密码、撤销和断线恢复。记录实际连接协议和脱敏诊断。
3. 按[双机检查步骤](verification-1.1.0.md)验证 WebView2 冷热启动、真实声卡和键鼠噪声、Wintun、游戏内加入和退出清理。没有 TURN，严格 NAT 和 UDP 阻断仍可能导致直连失败。
