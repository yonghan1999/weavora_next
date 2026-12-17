# 织界 1.3.0 Alpha 交付候选 · 可选备用中转

客户端优先直连。有合适的队友线路时可借用队友带宽。无法直连且没有可用队友时，已登录并进入永久房间的玩家可使用独立部署的 coturn。客户端在中转期间仍会重试直连。连通性仍受防火墙、上行带宽与运营商策略影响。

主站和普通信令节点都可以在同一台主机上加装中转，也可使用独立服务器。信令服务可照常使用 systemd、Docker、Caddy 或已有 Nginx。TURN 流量不经过 HTTP 反向代理。普通节点注册后不会自动成为中转，普通节点的信令进程无需访问主站密钥、邮箱或房间数据库。

## 1. 选择网络和运行环境

- 这里的工具面向 Linux、Python 3.10 以上、systemd 249 以上和受维护的 coturn 4.6 以上，按单个公网 IPv4 部署。常见云服务器可使用一一映射的私网 IPv4，要求 UDP 中转端口映射前后相同，支持访问本机公网中转端口。可选域名应有对应 A 记录。当前模板只配置 IPv4，请勿发布指向它的无效 AAAA 记录。
- 先用云防火墙限制入站，再通过发行版安装 coturn。Debian 12 / 13 或 Ubuntu 24.04 可运行 `sudo apt-get install coturn`。检查 `systemctl status coturn`、`command -v turnserver`、`id turnserver` 和 `sudo ss -lntup`。部分发行版安装时会启动默认服务。已有服务或端口冲突时换用独立主机或端口，避免停用、覆盖现有服务。若为本次新装且确认没有其他用途，请先停用发行版自动启动的默认实例。下方独立单元使用 `/usr/bin/turnserver` 和 `turnserver` 用户。
- 同步主站和中转机时钟。若有管理网、运维跳板机或内部服务使用公网地址，请逐一列出对应网段，用 `--deny 网段` 封禁，并配合下方出站规则。

## 2. 生成并校验

从可信 Linux 附件解压单架构目录，进入目录并运行 `sha256sum -c SIGNAL-SHA256SUMS.txt`。在中转机上执行以下命令，按提示输入真实公网 IPv4。工具只生成新目录，拒绝覆盖，不启动服务、不安装依赖、不改防火墙。不要把配置生成到仓库、网站目录、容器镜像或构建附件中。

```bash
read -rp '中转机公网 IPv4 ' PUBLIC_V4
sudo python3 -I turn_config.py create /etc/weavora-turn --public-ip "$PUBLIC_V4"
sudo python3 -I turn_config.py check /etc/weavora-turn --probe
```

如果公网 IP 映射到 `10.20.0.9`，已有独立域名与证书，并需封禁额外管理网段，**用下面的生成命令替代上面的 create 命令**，先换成真实值。证书文件在启动时须由 `turnserver` 用户可读。限制私钥读取权限并安排证书续期后重启独立中转服务，勿放宽主站证书或其他站点私钥的权限。

```bash
sudo python3 -I turn_config.py create /etc/weavora-turn \
  --public-ip "$PUBLIC_V4" --listen-ip 10.20.0.9 --host relay.example.org \
  --cert /etc/coturn/fullchain.pem --key /etc/coturn/privkey.pem \
  --deny 192.0.2.0/24 --deny 198.51.100.24/32
sudo python3 -I turn_config.py check /etc/weavora-turn --probe
```

- 随机密钥使用系统安全随机源生成 32 字节，编码为 64 位十六进制，保存在 `turnserver.conf` 和给主站的两行配置片段 `turn.env` 中。目录 0700，文件 0600。切勿把密钥放入命令行、终端输出、工单、截图或日志。
- `check` 根据 `settings.json` 重建预期配置，检查文件权限、密钥配对、允许的指令及取值。它能发现误改，不能防止有目录写权限的人同时改动所有文件。运行中只用 `check`。启动前加 `--probe` 会在本机短暂尝试绑定端口并检查证书与私钥能否配对，无法验证 DNS、公网可达性、服务用户读权限或证书信任链。端口冲突时请改用新目录重新生成。
- 用 `python3 -I turn_config.py create --help` 查看参数。默认每名用户 8 个分配，全机 160 个分配，单分配 1,000,000 字节/秒，整机 10,000,000 字节/秒，上下行分开计算。实际并发还受总带宽与可用中转端口限制。按预算调整 `--user-quota`、`--total-quota`、`--max-bps`、`--bps-capacity`，同时设置出口限速和流量告警。

## 3. 限制访问并启动

默认开放 TCP、UDP 3478 给客户端，使用证书时另放通 TCP 5349，UDP 49160 至 49359 用于中转。自定义 `--port`、`--tls-port`、`--min-port`、`--max-port` 时相应调整安全组。生成的配置启用 TURN REST 鉴权，禁止匿名分配、独立 STUN、管理 CLI、组播及面向目标的 TCP 中转，保留客户端通过 TCP 连接到中转机的能力。未指定证书时只发布 `turn:` 地址，指定后额外发布 `turns:` 地址。

模板限制回环、私网、链路本地、云元数据、保留网段和 IPv6 目标。**仍需用出站防火墙限制中转进程对本机敏感端口、管理网和内网的访问**，包括云平台特殊地址、路由或地址映射能到达的目标。保留对客户端的正常返回流量。两端可能在同一台机器上分配中转，不能笼统禁止本机公网 IP 的整个 UDP 中转端口段。凭据在有效期内可用于其他公网 UDP 目标，请按需限制出口并监控滥用。

确认 `systemctl cat weavora-turn.service` 未找到同名服务后，在中转机上执行。示例的 `LoadCredential` 把私有配置仅交给此服务，避免密钥出现在进程参数和环境中。不会接管默认 `coturn.service`。

```bash
sudo test ! -e /etc/systemd/system/weavora-turn.service &&
  sudo install -m 0644 weavora-turn.service /etc/systemd/system/weavora-turn.service
sudo systemctl daemon-reload
sudo systemctl start weavora-turn
sudo systemctl status weavora-turn
sudo ss -lntup
```

检查日志中无配置、绑定、权限或证书报错。证书版可另用 `openssl s_client -connect relay.example.org:5349 -servername relay.example.org -verify_hostname relay.example.org -verify_return_error </dev/null` 核对 TLS。通过后再执行 `sudo systemctl enable weavora-turn`。

## 4. 连接主站

信令和 coturn 在不同主机时，通过受保护的管理通道只把 `turn.env` 传至主站 root 的私有目录，例如 `/root/turn.env`，权限 0600。不要把 `accounts.env` 复制到普通节点。以下命令用于**首次启用**，默认同机。异机部署时把片段路径换为 `/root/turn.env`。先备份原有账号文件，确认信任中转机和配置来源。

```bash
sudo sh -ec '
  file=/etc/weavora/credentials/accounts.env
  part=/etc/weavora-turn/turn.env
  test -f "$file" && test ! -L "$file" && test -s "$part" || exit 1
  if grep -Eq "^[[:space:]]*WEAVORA_TURN_(URLS|SECRET)=" "$file"; then
    echo "已配置中转，请先检查现有配置，未作更改。" >&2
    exit 1
  fi
  printf "\n" >> "$file"
  cat "$part" >> "$file"
'
```

在维护窗口执行 `sudo weavora reload-accounts` 和 `sudo weavora status`。手工安装的主站改用 `sudo systemctl restart weavora-center`。仅需重启主站。已建立的信令和临时主持资格会中断，账号和永久房间数据保留。

- 每个主站的 `WEAVORA_TURN_URLS` 最多支持 8 个逗号分隔且显式带端口的地址，全部使用同一个 `WEAVORA_TURN_SECRET`。添加第二台可信中转机时，在生成命令加 `--share /root/turn.env` 复用第一台的私密片段。新片段只列出新机器的地址，请在主站合并 URL，两个字段各保留一行。共享密钥可用于签发整个中转池的凭据，仅限同一安全边界下的可信运维。
- 仅向当前联机永久房间的已登录成员发放临时凭据，用户名含十分钟后的到期时间与账号匿名标识。已有分配的生命周期由 coturn 管理。用户退房或被移除后，已签发凭据仍有剩余有效期。游客临时邀请没有服务器中转。
- [IP 测试模式](INSTALL.md#临时开启-ip-测试模式)的已登录房间沿用主站的中转配置。明文请求可能泄露临时中转凭据并产生带宽费用。请限制测试入口的来源和中转配额。关闭测试入口不会撤回已发放的凭据。
- 回退时注释或删除主站两项配置并重载，停止新凭据签发，保留直连和队友线路。确认流量结束后可用 `sudo systemctl disable --now weavora-turn` 停用此独立实例。轮换时重新生成到全新私有目录，在维护窗口同步替换所有可信中转机与主站两处密钥，重启并复测。妥善清理旧片段和临时副本。

## 5. 验收

本机已用 coturn 4.6.1 的独立回环进程验证匿名、错误签名和过期凭据的分配请求被拒绝、有效短期凭据可以分配，回环、私网、云元数据、自定义管理网和组播的权限请求均被拒绝。另用自签测试证书验证了端口预检、证书私钥匹配与本机 TLS 握手。测试使用临时配置，不开放公网端口。可在源码根目录复测。

```bash
TURN_SERVER=/usr/bin/turnserver python3 -B server/check/test_turn_config.py -v
python3 -B server/check/accounts.py /路径/weavora-signald
```

部署后仍须用两个已登录账号进入同一永久房间，确认正常网络直连，在受控测试网络限制双方直连，验证中转接通、文字和语音双向可用。恢复直连条件后确认自动切回、通话持续、分配和带宽释放。再检查长时间转发、证书续期、告警和费用。健康检查与配置校验无法替代跨网验收。
