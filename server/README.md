# 织界 0.6.0 Alpha6 · 信令服务

同一个 Rust 程序可以充当独立信令节点或中心。只有中心保存账号、永久房间与好友关系，并可提供公共节点目录、九位号码和临时 TURN 凭证。本版必须安装中心。经代理的独立节点拒绝房间连接，旧的注册与目录只供维护。独立进程默认也拒绝本机连接。仅无代理、无账号库的本机协议测试进程显式设置 WEAVORA_PROTOCOL_TEST=1 时可运行旧协议，禁止对外转发。

**日常使用**。先准备 HTTPS 和 WSS，按[账号与邮件](ACCOUNTS.md)配置发信服务，再验证注册、设备撤销、重启后重新进入[永久房间](ROOMS.md)。未配置 SMTP 无法注册或重设密码，已设密码的账号仍可登录。普通节点不用配置发信。

| 目标 | 部署方式 |
| --- | --- |
| 直连失败时为临时组队或永久房间提供备用中转 | [部署 coturn 并授权主站](TURN.md)，临时组队另开 `WEAVORA_GUEST_TURN=1` |
| 已有 Nginx，使用固定 IP 明文、域名加密或两者并行 | [一键部署](INSTALL.md)选 10 |
| 暂时用已有 HTTP 端口测试登录、保存房间和好友 | [临时开启 IP 测试模式](INSTALL.md#临时开启-ip-测试模式)，仅用专用测试邮箱和独立密码 |
| 用固定公网 IP 和可信证书运行中心 | [一键部署](INSTALL.md)选 1、9 或[手工部署中心](#固定-ip-部署中心) |
| 自建中心，分享 HTTPS 邀请链接 | [一键部署](INSTALL.md)选 1，也可使用 [Linux 二进制](#使用-linux-二进制包)或 [Docker Compose](#使用-docker-compose) |
| 将普通节点接入公共目录，或审核、撤销节点 | [注册和审核指南](REGISTRY.md) |

Alpha6 常规客户端默认中心是 `wss://api.weavora.nullptr.work/ws`。玩家界面隐藏服务器地址。测试人员可在[开发模式](ACCOUNTS.md#开发模式自检)核对当前中心或切换。明文入口仅限显式开启的 IP 测试。明文 HTTP / WS 无法验证服务器身份，可能被窃听或篡改。下文的手工 Caddy 部署仅提供可信 TLS，请把客户端中心也设置为对应的 `wss://主机/ws`。域名证书不能直接用于 IP。使用双入口时见[宿主 Nginx 部署](INSTALL.md#使用已有的宿主-nginx)。

**升级到 Alpha6** 时请[先备份原库并同步更新客户端和主站](INSTALL.md#升级和回退)。玩家在「好友」复制 8 位 ID，好友请求仍需对方确认。Alpha5 之前用于申请的小队链接、邀请码和二维码已失效。新邀请在玩家确认后直接入队，已加入成员和历史待审申请均保留。每间组队房间可容纳 2–8 人，进房默认静音，玩家可在同一房间各自开启或关闭游戏联机。

小队文字大厅、在线私信及其[临时附件](ROOMS.md#大厅和私信附件)由主站转交，主站可读。客户端通过信令服务交换加密的 WebRTC 协商消息，语音、通话内聊天和游戏数据优先直连。已建立的连接可在信令离线后继续通信，新加入或重连可能需要等待服务恢复。主站可选配 [TURN 中转](TURN.md)，直连恢复后客户端会自动切回。普通信令节点不签发 TURN 凭据。

## 一键部署

在 Linux 主机上解压可信的 Linux 构建附件后进入该目录。校验通过后运行安装器。

```sh
sha256sum -c SHA256SUMS.txt
sudo bash install.sh
```

已有宿主 Nginx 时使用 `10`，根据提示将所需片段加入自己的站点，证书仍由站点管理员管理。需要安装器接管 80、443 时，有 Docker Engine 和 Compose v2 可选 `9`，再选 `1` 部署中心或 `2` 部署普通节点。也可以直接选 `1` 或 `2` 使用 systemd。按提示填写地址和证书邮箱。安装后使用 `sudo weavora` 管理。普通节点需要加入公共目录时再选 `3`。菜单 9 由 Caddy 容器管理证书，直接安装使用 Certbot 和 systemd。详见[一键部署、更新和回滚](INSTALL.md)。已使用安装器的主机无需执行下方手工安装步骤。

## 估算内存

邮箱准入前的 1.3.0 在 Linux x86-64 本机的 3 轮加密入口测试中，128 个房主和 384 个访客同时在线并完成一轮信令交换时，Rust 静态发布版的常驻内存中位数为 10.89 MiB，Caddy 2.11.9 另占 99.67 MiB。普通信令进程另做了一小时持续建房和退出测试，2,880 个房间均完成信令往返。测试未开启账号与房间数据库，也未测量语音、画面和文件的中转开销。实际资源需求还与连接数、TLS、操作系统和网络缓冲区有关。成功入房的队友会退出信令连接，不能据此统计房间人数。完整测量方法见 [资源测试](https://github.com/yonghan1999/weavora_next/blob/main/server/bench/README.md)。

## 固定 IP 部署中心

以下是手工部署方案，供拥有目标 IP 的管理员在专用 Linux 主机上执行。无需域名或 Docker。先验证下载包的 SHA-256、解压并进入目录。示例使用 systemd、Caddy 2.11 官方软件包（服务与运行用户均为 `caddy`）和 Certbot 5.4 或更新版本。请校准时间，允许公网入站 TCP 80 和 443，确保端口没有其他站点占用。不要对公网开放 8765。

### 1. 安装中心

首次安装时创建独立系统账号。随包的 [systemd 单元](weavora-center.service) 默认公布官方域名。**手工部署 IP 中心时**，先将该文件中 `-public` 后的地址替换为实际的 IP 入口，例如 `wss://101.42.1.164/ws`。确保下文的证书与 Caddy 配置使用同一 IP。单元会自动创建权限为 0700 的 `/var/lib/weavora`，审核命令仅通过此目录下的本机 Unix 套接字执行。

```sh
sudo useradd --system --user-group --no-create-home --home-dir /var/lib/weavora --shell /usr/sbin/nologin weavora
sudo install -m 0755 weavora-signald /usr/local/bin/weavora-signald
sudo install -m 0644 weavora-center.service /etc/systemd/system/
sudo install -d -o root -g root -m 0700 /etc/weavora/credentials
sudo touch /etc/weavora/credentials/accounts.env
sudo chmod 0600 /etc/weavora/credentials/accounts.env
sudoedit /etc/weavora/credentials/accounts.env
sudo systemctl daemon-reload
sudo systemctl enable --now weavora-center
sudo -u weavora /usr/local/bin/weavora-signald -registry /var/lib/weavora list
curl -fsSi http://127.0.0.1:8765/healthz
```

健康检查应返回 204。中心无需其他节点注册即可独立建房。

### 2. 申请 IP 证书并配置 Caddy

以下命令只用于一台新装的专用主机，执行前请备份已有 Caddy 配置。共用主机需要另行合并站点、配置 HTTP-01 验证和默认证书。IP 连接通常不发送 SNI，证书的 SAN 必须包含目标 IP。普通域名证书和 Caddy 的本地 CA 无法满足此要求。

```sh
certbot --version
sudo systemctl stop caddy
sudo certbot certonly --standalone --preferred-profile shortlived \
  --ip-address 101.42.1.164 --cert-name weavora-ip
```

按 Certbot 的提示完成账户注册和验证。若失败，先检查 80 端口、公网地址、系统时间和 CA 返回的错误。确认 Certbot 显示的证书目录确为 `/etc/letsencrypt/live/weavora-ip` 后再安装代理配置和钩子。

```sh
sudo install -o root -g root -m 0644 Caddyfile-IP /etc/caddy/Caddyfile
sudo install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
sudo install -o root -g root -m 0755 deploy-ip-cert.sh /etc/letsencrypt/renewal-hooks/deploy/weavora-caddy
sudo env RENEWED_LINEAGE=/etc/letsencrypt/live/weavora-ip /etc/letsencrypt/renewal-hooks/deploy/weavora-caddy
sudo systemctl enable --now caddy
```

[IP 代理配置](Caddyfile-IP) 只使用 TCP 443，保留 80 给 Certbot 续期。Caddy 管理套接字仅本机服务账号可用。[续期钩子](deploy-ip-cert.sh) 只处理指定证书，将证书链与私钥复制为 `root:caddy`、0640 权限，验证配置后强制重新加载。保留 `/etc/letsencrypt` 的原有权限，勿将私钥放进发布包或注册目录。

### 3. 启用续期并验证

Let's Encrypt 的 `shortlived` 证书有效期约六天。确认 Certbot 的自动续期任务**每天至少运行两次**，并监控 443 实际提供的证书与任务失败日志。使用发行版的 `certbot.timer` 时执行第一条命令。使用 snap 时检查 `snap services certbot` 中的 `certbot.renew` 是否已启用，无需重复配置计时器。

```sh
sudo systemctl enable --now certbot.timer
systemctl list-timers --all | grep certbot
sudo certbot renew --cert-name weavora-ip --dry-run --run-deploy-hooks
curl -fsSi https://101.42.1.164/healthz
curl -fsS https://101.42.1.164/v1/nodes
openssl s_client -connect 101.42.1.164:443 -noservername -verify_ip 101.42.1.164 \
  -verify_return_error </dev/null | openssl x509 -noout -dates -ext subjectAltName
```

从外网检查 204、证书和目录中官方节点的地址。用两个客户端实测自动建房和九位号审批，逐项确认 `/ws` 与 `/numbers` 都能升级 WebSocket。访问日志和错误报告不要包含注册令牌、邀请凭据或完整信令。续期或重载失败时，检查 `journalctl -u caddy -u weavora-center` 和 Certbot 日志。修复后重跑上面的 `sudo env RENEWED_LINEAGE=…` 命令并复查在线证书。证书失效期间使用可信的备用信令或 WV1 手动交换，不要绕过证书校验或改用公网明文 WS。

## 使用 Docker Compose

一键部署支持公网 IP、域名、中心和普通节点，详见[安装器的 Docker 选项](INSTALL.md#docker-与-caddy-安装)。下方是手工部署域名中心的示例。首次部署应先按[账号与邮件](ACCOUNTS.md)准备发信配置。

适用于 Linux 上的 Docker Engine、BuildKit 和 Compose v2。此处与下方中心示例均使用域名，将 `join.example.org` 换成自己控制的域名。有 IPv4 单栈玩家时必须能通过 IPv4 访问。请先设置 DNS，允许服务器接收 TCP 80、443 请求，并确保端口没有被其他服务占用。错误的 AAAA 记录可能影响证书申请或双栈访问。

内存较小的服务器建议下载对应架构的 `Weavora-signald-0.6.0-Linux-amd64.tar.gz` 或 `Weavora-signald-0.6.0-Linux-arm64.tar.gz`，校验 SHA-256 后进入解压目录。包内的 Dockerfile 直接使用预编译程序。也可以进入源码的 `server/` 目录，此时首次构建需要下载 Rust 镜像和依赖。两种目录都可以执行以下命令。

```sh
export WEAVORA_DOMAIN=join.example.org
export WEAVORA_PRIVATE_DIR=/var/lib/weavora-compose
sudo install -d -m 700 "$WEAVORA_PRIVATE_DIR"
sudo install -d -o 65532 -g 65532 -m 700 "$WEAVORA_PRIVATE_DIR/state"
# 首次安装，在私有目录外准备好受保护的发信配置文件，按 ACCOUNTS.md 填写
sudo install -o 65532 -g 65532 -m 600 /etc/weavora/credentials/accounts.env "$WEAVORA_PRIVATE_DIR/accounts.env"
docker compose config
docker compose up -d --build
docker compose ps
docker compose logs --tail 30 caddy signal
curl -i "https://$WEAVORA_DOMAIN/healthz"
```

可把两个变量写入当前目录的 `.env`。私有目录须为绝对路径，放在构建目录之外。上例使用 Linux 默认 Docker 用户映射。备份时包括私有目录，替换凭据后重新创建容器。Caddy 自动申请和续期 HTTPS 证书，首次申请可能需要等待。正常时健康检查返回 HTTP 204。两个容器共用网络命名空间，Rust 只监听其中的 `127.0.0.1:8765`，无需发布该端口。管理接口关闭，改动 Caddyfile 后需要重启服务。

若源码构建经过需要内部 CA 的企业代理，可通过 Compose 的 `build.secrets` 将可信的完整 CA 证书包作为 `ca-bundle` 提供给 BuildKit。该文件只在 Cargo 构建步骤挂载，不进入运行镜像。无需关闭 TLS 校验。

## 使用 Linux 二进制包

在构建附件中选择系统对应的 `Linux-amd64` 或 `Linux-arm64` 压缩包。用随附的 `SHA256SUMS.txt` 校验压缩包，解压后可在非特权用户下启动。邀请页面已嵌入程序。示例假设 Caddy 和程序位于同一台受信任的主机。

```sh
# 使用服务账号，预先按 ACCOUNTS.md 准备仅该账号可读的发信配置
mkdir -m 700 -p "$HOME/weavora-state"
export WEAVORA_ACCOUNT_FILE="$HOME/accounts.env"
./weavora-signald -listen 127.0.0.1:8765 -trusted-proxy 127.0.0.1 -registry "$HOME/weavora-state" -public wss://join.example.org/ws
```

另开终端，在解压目录中运行以下命令。Caddy 需要绑定 TCP 80、443 的权限，生产环境建议由系统服务管理这两个进程。若已有 Caddy，请合并站点配置并确保它能从同一网络命名空间访问回环地址。

```sh
export WEAVORA_DOMAIN=join.example.org
caddy validate --config Caddyfile
caddy run --config Caddyfile
```

默认监听地址为 `127.0.0.1:8765`，仅允许回环地址。无域名明文测试按[IP 测试说明](INSTALL.md#临时开启-ip-测试模式)配置。跨网使用公网反向代理。WS 明文传输可能泄露连接元数据和恢复凭据，推荐配置可信证书并使用 WSS。

## 验收与排错

1. 访问 `https://join.example.org/`。没有邀请码时页面会提示邀请链接无效，这表示根路径已正确转发。小队邀请链接为 `https://主站地址/#room=32位小写十六进制邀请码`。用户确认网页来源可信后打开客户端，核对队名和图标，点「确认加入」即可直接入队。邀请可以转发，请只发给可信队友。其他主站的邀请不会切换登录目标。临时房间使用 `https://信令地址/#22位邀请凭据`。邀请页支持中文与英文，读取后会从地址栏移除片段，需要复制时请使用页面上的「复制邀请链接」。
2. 双方登录同一中心后，房主选择「临时组队」并建房。Rust 服务在创建房间的回复中声明支持邀请链接。自定义 WebSocket 路径使用完整 WSS 邀请。
3. 分享客户端生成的完整 HTTPS 邀请。队友确认域名后可通过安装版打开，浏览器拒绝唤起或使用便携版时，复制整个链接到大厅。请与队友使用同一次构建，更新后重建房间。
4. 若健康检查成功但建房失败，确认代理保留了 WebSocket Upgrade，访问路径确为 `/ws`，且空闲超时至少 60 秒。HTTP 400 可能是转发来源格式错误，429 表示触发限流或已达连接上限。502 时检查 Rust 进程、监听端口与代理网络。
5. 如果能收到邀请但连接超时，双方打开「网络设置 → 检测连接」并检查 UDP 连通性。信令服务机的地址不能代替玩家自己的公网候选。

## 信任边界与资源限制

- 默认忽略 `X-Forwarded-For`。启用 `-trusted-proxy` 后，仅当直连对端为指定地址才接受该字段，且必须恰好是一个 IP。示例中 Caddy 直接接收公网请求，默认覆盖外部传入的该字段。请勿让不受信任的程序共用该回环地址，也不要直接信任外部请求头。前置 CDN、额外代理或改写来源的 Docker 端口转发可能让所有用户共用同一配额，部署时须确认 Caddy 看得到真实来源。
- 连接来源、派生房间索引、临时连接 ID、房主恢复凭据及消息大小对服务端可见。信令房间保存在内存中。邀请凭据位于 URL 的 `#` 后，浏览器正常加载页面时不会将其发给 HTTP 服务，但页面脚本可以读取。不要在日志中写入完整邀请、凭据或信令内容，也不要给邀请页加第三方脚本。只向可信队友分享链接，泄露时请撤销。
- `/ws` 最多 128 个房间，512 条 WebSocket，单房间最多 16 条访客信令连接。单个 IPv4 或 IPv6 /64 每分钟最多 60 次未完成认证的升级请求，通过登录验证即归还名额，与 `/numbers` 共用。每条 `/ws` 连接每 10 秒最多 100 条信令、512 KiB 有效载荷，登录房主另有 128 条访客中转审批额度，单帧最多 128 KiB。发送队列满时移除慢客户端。建议中心进程预留 4096 个文件描述符。
- 启用临时组队中转后，中心通过已有的 `/ws` 连接向已双向交换信令的房主和访客分别签发短期凭据。无需公开新的 HTTP 接口或把 TURN 密钥发给客户端。每对连接每端最多签发一次，每账号每 10 分钟最多签发 24 次，同一 IPv4 或 IPv6 /64 合计最多 288 次，详见[中转限制](TURN.md#4-连接主站)。
- `/numbers` 另有 512 条连接和 256 个活跃号码的上限。号码最多保留 6 小时，访客等待审批最长 60 秒。中心可见号码、目标节点、临时公钥、请求标识和加密的审批回复。房主应通过已有的可信沟通渠道核对双方显示的校验码再同意。节点注册数据会持久化，临时房间号与其入房请求仅在内存中保存。
- 登录票据等待 5 秒，随后加入消息等待 10 秒，每 15 秒发送心跳，45 秒未收到心跳应答则断开。访客单次协商最多 90 秒。房主断线后暂留 2 分钟供凭据恢复，房间最长保留 24 小时。重启会清空预约和连接，复测时请使用新的邀请。

## 更新与回退

先按[升级和回退](INSTALL.md#升级和回退)停服备份完整数据与配置，按[安装器说明](INSTALL.md#启用中心账号与升级)使用同版包更新。`sudo weavora rollback` 只切换程序。切换后用 `sudo weavora status` 和客户端核对实际入口。

手工更新前记录源码版本或保留上一个二进制包。Docker 部署切换到目标版本的源码后在相同目录执行 `docker compose up -d --build`，回退时用先前版本重复该步骤。保留 Caddy 的持久卷和域名设置。使用独立程序时先停旧进程再替换二进制，确认健康检查和新建房间都成功。

手工部署的中心更新前停服并备份服务单元、完整的 `/var/lib/weavora`（含账号、房间、节点目录及 SQLite 日志）和 `/etc/weavora/credentials`，限制备份权限。停止 `weavora-center` 后替换程序，再启动并检查健康、节点目录、发号与入房。回退时同步恢复对应的程序和单元，确认可读取登记数据并保留最新的审核和撤销状态。第三方节点需等下一次心跳才恢复在线。重启后请房主重新核对并分享新号码。

## 从源码构建与验证

安装器只用 Python 标准库和 Bash。修改 `server/installer/*.py` 后，运行 `node scripts/package-server.mjs --refresh-installer` 同步启动器中的模块摘要，否则打包会失败。在仓库根目录运行 `python3 -B -m unittest discover -s server/check -p 'test_*.py'` 和 `bash server/install.sh install-center --dry-run`。将 `CADDY` 和 `CERTBOT` 指向本机 Caddy 2.11.9 与虚拟环境中的 Certbot 5.4.0 可额外运行真实代理轮换和参数解析测试。

在仓库根目录执行。本机构建需要 Rust stable 和 C 编译器，开发时启用 rustfmt 和 Clippy。跨架构打包还需 GNU tar、binutils 和 Zig。可用 `python3 -m pip install --target /tmp/wv-zig ziglang==0.14.1`，在打包时将 `/tmp/wv-zig/ziglang` 加入 PATH。协议检查需要 Node.js 24，Go 对照需要项目指定的 Go 工具链。以下示例假设未覆盖 Cargo 的构建输出目录。

```sh
cargo fmt --manifest-path server/Cargo.toml --check
cargo clippy --locked --manifest-path server/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path server/Cargo.toml
cargo build --release --locked --manifest-path server/Cargo.toml
bin=server/target/release/weavora-signald
node server/check/check.mjs "$bin"
node server/check/registry.mjs "$bin"
node server/check/numbers.mjs "$bin"
python3 -B server/check/accounts.py "$bin"
python3 -B server/check/guest_turn.py "$bin"
node server/check/landing.mjs "$bin"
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
# 使用打包生成的静态二进制。Docker 本地导入，无需缓存镜像。示例为 AMD64。
python3 -B server/check/nginx_install.py server/target/x86_64-unknown-linux-musl/release/weavora-signald --backend-only
# 本机还有 Nginx 时，验证两个入口和实际 TLS 代理
python3 -B server/check/nginx_install.py server/target/x86_64-unknown-linux-musl/release/weavora-signald
```

生命周期测试约 45 秒，检查连接上限、注册超时和心跳。代理测试使用隔离的临时 CA，验证 HTTPS、WSS、伪造转发头覆盖和独立来源配额。浏览器测试覆盖三端加入、凭据轮换、断线恢复及信令离线后的点对点通信。内存与持续运行测试见 [基准说明](https://github.com/yonghan1999/weavora_next/blob/main/server/bench/README.md)。
