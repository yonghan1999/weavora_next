# 织界 1.1.0 信令服务

房主在客户端填写 `wss://join.example.org/ws` 后，可以分享一条 HTTPS 邀请链接。朋友打开链接，确认服务域名并按提示加入。把示例中的 `join.example.org` 换成你自己的域名。域名应指向双方都能访问的服务器，有 IPv4 单栈玩家时必须能通过 IPv4 访问。

客户端使用信令服务交换加密的 WebRTC 协商消息。语音、聊天和游戏包继续点对点传输。已有连接可在信令离线后继续通信，新加入或重连可能需要等待服务恢复。没有 TURN 中继，网络阻断 UDP 时仍可能无法直连。

## 估算内存

Linux x86-64 本机 6 轮压力测试中，128 个房主和 384 个访客同时在线并完成一轮信令交换时，Rust 静态发布版的常驻内存中位数为 9.87 MiB，Caddy 2.11.9 另占 101.26 MiB。实际资源需求还与连接数、TLS、操作系统和网络缓冲区有关。房间建立后，成功入房的队友会退出信令连接。完整测量方法见 [资源测试](https://github.com/yonghan1999/weavora_next/blob/main/server/bench/README.md)。

## 使用 Docker Compose

适用于 Linux 上的 Docker Engine、BuildKit 和 Compose v2。请先设置 DNS，允许服务器接收 TCP 80、443 请求，并确保端口没有被其他服务占用。错误的 AAAA 记录可能影响证书申请或双栈访问。

内存较小的服务器建议下载对应架构的 `Weavora-signald-1.1.0-Linux-amd64.tar.gz` 或 `Weavora-signald-1.1.0-Linux-arm64.tar.gz`，校验 SHA-256 后进入解压目录。包内的 Dockerfile 直接使用预编译程序。也可以进入源码的 `server/` 目录，此时首次构建需要下载 Rust 镜像和依赖。两种目录都可以执行以下命令。

```sh
export WEAVORA_DOMAIN=join.example.org
docker compose config
docker compose up -d --build
docker compose ps
docker compose logs --tail 30 caddy signal
curl -i "https://$WEAVORA_DOMAIN/healthz"
```

也可以把 `WEAVORA_DOMAIN=join.example.org` 单独写入当前目录的 `.env` 以便后续操作。变量中只填写你控制的域名。Caddy 自动申请和续期 HTTPS 证书，首次申请可能需要等待。正常时健康检查返回 HTTP 204。两个容器共用网络命名空间，Rust 只监听其中的 `127.0.0.1:8765`，无需发布该端口。管理接口关闭，改动 Caddyfile 后需要重启服务。

若源码构建经过需要内部 CA 的企业代理，可通过 Compose 的 `build.secrets` 将可信的完整 CA 证书包作为 `ca-bundle` 提供给 BuildKit。该文件只在 Cargo 构建步骤挂载，不进入运行镜像。无需关闭 TLS 校验。

## 使用 Linux 二进制包

在构建附件中选择系统对应的 `Linux-amd64` 或 `Linux-arm64` 压缩包。用随附的 `SHA256SUMS.txt` 校验压缩包，解压后可在非特权用户下启动。邀请页面已嵌入程序。示例假设 Caddy 和程序位于同一台受信任的主机。

```sh
./weavora-signald -listen 127.0.0.1:8765 -trusted-proxy 127.0.0.1
```

另开终端，在解压目录中运行以下命令。Caddy 需要绑定 TCP 80、443 的权限，生产环境建议由系统服务管理这两个进程。若已有 Caddy，请合并站点配置并确保它能从同一网络命名空间访问回环地址。

```sh
export WEAVORA_DOMAIN=join.example.org
caddy validate --config Caddyfile
caddy run --config Caddyfile
```

默认监听地址为 `127.0.0.1:8765`，仅允许回环地址。直接在本机测试明文 WS 时省略 `-trusted-proxy`。跨网客户端使用受信任证书的 WSS。

## 验收与排错

1. 访问 `https://join.example.org/`。没有邀请码时页面会提示链接不完整，这表示根路径已正确转发。
2. 房主使用跨网联机，进入「网络设置 → 高级网络设置」并填写 `wss://join.example.org/ws`，随后建房。Rust 服务在创建房间的回复中声明支持邀请链接。旧服务或自定义 WebSocket 路径仍可使用原有邀请方式。
3. 分享客户端生成的完整 HTTPS 邀请。队友确认域名后可通过安装版打开，浏览器拒绝唤起或使用便携版时，复制整个链接到大厅。旧客户端可用同一服务的短码或完整 WSS 邀请。
4. 若健康检查成功但建房失败，确认代理保留了 WebSocket Upgrade，访问路径确为 `/ws`，且空闲超时至少 60 秒。HTTP 400 可能是转发来源格式错误，429 表示触发限流或已达连接上限。502 时检查 Rust 进程、监听端口与代理网络。
5. 若提示信令在线但打洞超时，检查双方「检测跨网条件」及 UDP 连通性。信令服务机的地址不能代替玩家自己的公网候选。

## 信任边界与资源限制

- 默认忽略 `X-Forwarded-For`。启用 `-trusted-proxy` 后，仅当直连对端为指定地址才接受该字段，且必须恰好是一个 IP。示例中 Caddy 直接接收公网请求，默认覆盖外部传入的该字段。请勿让不受信任的程序共用该回环地址，也不要直接信任外部请求头。前置 CDN、额外代理或改写来源的 Docker 端口转发可能让所有用户共用同一配额，部署时须确认 Caddy 看得到真实来源。
- 连接来源、派生房间索引、临时连接 ID、房主恢复凭据及消息大小对服务端可见。状态保存在内存中。邀请凭据位于 URL 的 `#` 后，浏览器正常加载页面时不会将其发给 HTTP 服务。不要在日志中写入完整邀请、凭据或信令内容，也不要给邀请页加第三方脚本。只向可信队友分享链接，泄露时请撤销。
- 最多 128 个房间，512 条 WebSocket，单房间最多 16 条访客信令连接。单个 IPv4 或 IPv6 /64 每分钟最多 60 次升级请求。每连接每 10 秒最多 100 条信令、512 KiB 有效载荷，单帧最多 128 KiB。发送队列满时移除慢客户端。建议为进程预留至少 1024 个文件描述符。
- 首帧等待 10 秒，每 15 秒发送心跳，45 秒未收到心跳应答则断开。访客单次协商最多 90 秒。房主断线后暂留 2 分钟供凭据恢复，房间最长保留 24 小时。重启会清空预约和连接，复测时请使用新的邀请。

## 更新与回退

更新前记录源码版本或保留上一个二进制包。Docker 部署切换到目标版本的源码后在相同目录执行 `docker compose up -d --build`，回退时用先前版本重复该步骤。保留 Caddy 的持久卷和域名设置。使用独立程序时先停旧进程再替换二进制，确认健康检查和新建房间都成功。

也可停用 Rust 服务并按源码的 [Go 服务指南](https://github.com/yonghan1999/weavora_next/blob/main/cmd/signald/README.md) 在相同地址运行兼容服务。Go 版仅支持原有 WSS 邀请和短码，代理后使用共享的 IP 限额，旧 HTTPS 邀请页将不可用。房主重新分享邀请即可。两种服务都不可用时，可改用 WV1 手动邀请。

## 从源码构建与验证

在仓库根目录执行。构建只需 Rust stable，开发时启用 rustfmt 和 Clippy。协议检查需要 Node.js 24，Go 对照需要项目指定的 Go 工具链。以下示例假设未覆盖 Cargo 的构建输出目录。

```sh
cargo fmt --manifest-path server/Cargo.toml --check
cargo clippy --locked --manifest-path server/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path server/Cargo.toml
cargo build --release --locked --manifest-path server/Cargo.toml
bin=server/target/release/weavora-signald
node server/check/check.mjs "$bin"
go build -o server/target/go-signald ./cmd/signald
node server/check/check.mjs server/target/go-signald
```

以下 Linux 测试只在本机建立连接，使用临时端口。代理测试需要 Caddy 2.11，浏览器测试还需安装项目 NPM 依赖和 Playwright Chromium。HTTPS 联调另需 OpenSSL 与 NSS 工具包的 certutil。

```sh
node server/check/lifecycle.mjs "$bin"
CADDY="$(command -v caddy)" node server/check/proxy.mjs "$bin"
npm ci
npx playwright install chromium
node server/check/client.mjs "$bin"
npm run build
node server/check/https.mjs "$bin" "$(command -v caddy)"
```

生命周期测试约 45 秒，检查连接上限、注册超时和心跳。代理测试使用隔离的临时 CA，验证 HTTPS、WSS、伪造转发头覆盖和独立来源配额。浏览器测试覆盖三端加入、凭据轮换、断线恢复及信令离线后的点对点通信。内存与持续运行测试见 [基准说明](https://github.com/yonghan1999/weavora_next/blob/main/server/bench/README.md)。
