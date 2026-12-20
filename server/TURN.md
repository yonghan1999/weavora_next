# 织界 1.3.0 Alpha5 · 可选备用中转

客户端优先直连。在线自动邀请的前两轮会换向尝试直连。两轮都未连上时，支持中转的房间可以在第三轮请求 TURN。中转期间客户端会继续尝试直连，成功后自动切回。连通性仍受防火墙、上行带宽与运营商策略影响。

| 加入方式 | 主站要求 | 如何获取短期凭据 |
| --- | --- | --- |
| 小队内的组队房间，含已登录的 IP 测试房间 | 配好 `WEAVORA_TURN_URLS` 和 `WEAVORA_TURN_SECRET` | 主站校验账号和当前房间成员资格 |
| 登录后选择「临时组队」，通过完整在线邀请或九位房间号加入 | 同上，另开 `WEAVORA_GUEST_TURN=1`，默认关闭 | 入房时通过中心双向交换信令。两名访客之间由房主自动核对成员资格，各自向中心申请 |
| 同一网络、手动交换 WV1、通过普通节点或独立 Go 服务建立的临时邀请 | 不提供临时中转 | 这些方式没有可签发凭据的中心信令连接 |

小队邀请确认后获得成员资格。进入组队房间后，语音和游戏联机使用同一活动的连接，玩家各自决定是否开启联机。主站按当前活动的 `roomId` 和 `epoch` 校验中转权限。玩家 ID 和小队邀请都不能替代中转凭据。

九位号和自动邀请使用当前登录的中心。双方用同版客户端和各自的邮箱登录同一个开通备用线路的中心。需要排查时，在[开发模式](ACCOUNTS.md#开发模式自检)核对主站地址。

- **WS 临时邀请**只接受与信令地址主机名完全相同的 TURN 地址。例如信令地址为 `ws://公网IP:18080/ws` 时，需要发布同一个公网 IP 的 TURN 地址，端口可不同。解析到该 IP 的另一域名也不匹配。两位玩家可以使用不同的公网 IP。
- **WSS 临时邀请**默认也只接受相同主机名。跨主机提供 TURN 时，双方都要登录同一可信的加密主站。

主站和普通信令节点都可以在同一台主机上加装中转，也可使用独立服务器。信令服务可照常使用 systemd、Docker、Caddy 或已有 Nginx。TURN 流量不经过 HTTP 反向代理。普通节点注册后不会自动成为中转，普通节点的信令进程无需访问主站密钥、邮箱或房间数据库。

## 1. 选择网络和运行环境

- 这里的工具面向 Linux、Python 3.10 以上、systemd 249 以上和受维护的 coturn 4.6 以上，按单个公网 IPv4 部署。常见云服务器可使用一一映射的私网 IPv4，要求 UDP 中转端口映射前后相同，支持访问本机公网中转端口。可选域名应有对应 A 记录。当前模板只配置 IPv4，请勿发布指向它的无效 AAAA 记录。
- 先用云防火墙限制入站，再通过发行版安装 coturn。Debian 12 / 13 或 Ubuntu 24.04 可运行 `sudo apt-get install coturn`。检查 `systemctl status coturn`、`command -v turnserver`、`id turnserver` 和 `sudo ss -lntup`。部分发行版安装时会启动默认服务。已有服务或端口冲突时换用独立主机或端口，避免停用、覆盖现有服务。若为本次新装且确认没有其他用途，请先停用发行版自动启动的默认实例。下方独立单元使用 `/usr/bin/turnserver` 和 `turnserver` 用户。
- 同步主站和中转机时钟。若有管理网、运维跳板机或内部服务使用公网地址，请逐一列出对应网段，用 `--deny 网段` 封禁，并配合下方出站规则。

## 2. 生成并校验

从可信 Linux 附件解压单架构目录，进入目录并运行 `sha256sum -c SIGNAL-SHA256SUMS.txt`。已有主站请先在维护窗口[备份和升级](INSTALL.md#启用中心账号与升级)，同步更新双方客户端。旧版主站可能拒绝含新配置项的文件。工具只生成新目录，拒绝覆盖，不启动服务、不安装依赖、不改防火墙。不要把配置生成到仓库、网站目录、容器镜像或构建附件中。

### 示例 A · Debian 已有 coturn，保留原服务

例如 `coturn.service` 已占用 3478 和 UDP 49152–65535，且原服务使用长期账号。保留它和 `/etc/turnserver.conf`。在宿主机另开 `weavora-turn.service`，使用独立密钥和端口。Docker 主站和宝塔 Nginx 可以继续运行。已有可供织界使用的 TURN REST 实例时也可直接转到第 4 节。

```bash
ip -4 -br addr
cat /proc/sys/net/ipv4/ip_local_port_range
sudo ss -lntup
```

先核对本机网卡和公网 IPv4 的映射，确认新端口未被其他服务使用。3479 有时也是老实例的备用监听端口。这里选用 TCP 和 UDP 3479，UDP 中转段为 28000–28199，避开常见的 Linux 临时端口范围 32768–60999。若有冲突，请换用空闲且不在系统临时端口范围内的端口。使用 48000–48199 等范围前要确认系统已预留，避免临时连接抢占。不要覆盖现有内核预留设置。

在已校验的单架构目录中用 Bash 执行。云主机使用一一映射时，第二项填公网地址对应的本机私网 IPv4。如果公网 IPv4 直接绑定在网卡上，第二项可回车。

```bash
read -rp '中转机公网 IPv4 ' PUBLIC_V4
read -rp '对应的本机网卡 IPv4（与公网相同时回车） ' LISTEN_V4
sudo python3 -I turn_config.py create /etc/weavora-turn \
  --public-ip "$PUBLIC_V4" --listen-ip "${LISTEN_V4:-$PUBLIC_V4}" \
  --port 3479 --min-port 28000 --max-port 28199 \
  --user-quota 8 --total-quota 40 --max-bps 256000 --bps-capacity 1000000 &&
  sudo python3 -I turn_config.py check /etc/weavora-turn --probe
```

这组参数限制单个分配每方向 256,000 字节/秒，实例每方向 1,000,000 字节/秒。请按可用带宽和预算调整。通过后转到第 3 节，**只为本例新增 TCP 和 UDP 3479、UDP 28000–28199**，云安全组和主机防火墙需一致。原有业务的端口保持不变。

### 示例 B · 新主机的默认端口或 TLS

使用下面的命令时，确认默认端口可用。已执行示例 A 的主机跳过本例。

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

### 两种配置的校验与配额

- 随机密钥使用系统安全随机源生成 32 字节，编码为 64 位十六进制，保存在 `turnserver.conf` 和给主站的两行配置片段 `turn.env` 中。目录 0700，文件 0600。切勿把密钥放入命令行、终端输出、工单、截图或日志。
- `check` 根据 `settings.json` 重建预期配置，检查文件权限、密钥配对、允许的指令及取值。它能发现误改，不能防止有目录写权限的人同时改动所有文件。运行中只用 `check`。启动前加 `--probe` 会在本机短暂尝试绑定端口并检查证书与私钥能否配对，无法验证 DNS、公网可达性、服务用户读权限或证书信任链。端口冲突时请改用新目录重新生成。
- 用 `python3 -I turn_config.py create --help` 查看参数。默认每名用户 24 个分配（12 人时每人可能同时连接另外 11 人，多种连接方式和画面共享也会占用分配，需根据压测调整），全机 160 个分配，单分配 1,000,000 字节/秒，整机 10,000,000 字节/秒，上下行分开计算。实际并发还受总带宽与可用中转端口限制。按预算调整 `--user-quota`、`--total-quota`、`--max-bps`、`--bps-capacity`，同时设置出口限速和流量告警。

## 3. 限制访问并启动

按实际配置放通端口。示例 A 使用 TCP 和 UDP 3479、UDP 28000–28199。示例 B 默认使用 TCP 和 UDP 3478、UDP 49160–49359，有证书时另放通 TCP 5349。生成的配置启用 TURN REST 鉴权，拒绝无凭据分配，禁用独立 STUN、管理 CLI、组播及面向目标的 TCP 中转，保留客户端通过 TCP 连接到中转机的能力。未指定证书时只发布 `turn:` 地址，指定后额外发布 `turns:` 地址。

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

**默认关闭临时组队中转。** 启用前先限制带宽、设置费用告警、核对来源 IP 和出站规则。启用后，能建立两条匹配信令连接的人也有机会取得临时凭据。限流无法阻止所有滥用。

在运行 Rust 中心的宿主机上操作。安装器管理的 Docker 主站会将 `/etc/weavora/credentials/accounts.env` 只读挂载到容器的 `/weavora-accounts.env`。不要直接编辑容器。沿用 `/ws` 和 `/numbers` 的 WebSocket 代理，须覆盖外部传入的 `X-Forwarded-For` 为真实客户端单个 IP。无需增加 HTTP 路径或公开 8765。

**首次同时启用永久房间和临时组队**，以下命令先备份主站账号配置，再追加由工具生成的两项和访客开关。只想启用永久房间时，省略写入 `WEAVORA_GUEST_TURN=1` 的那一行。命令按同机部署编写。异机时，通过受保护的管理通道只把可信的 `turn.env` 传至主站 root 私有目录，例如 `/root/turn.env`，权限 0600，并替换 `part` 的路径。不要把 `accounts.env` 复制到普通节点。

```bash
sudo sh -ec '
  umask 077
  file=/etc/weavora/credentials/accounts.env
  part=/etc/weavora-turn/turn.env
  test -f "$file" && test ! -L "$file" && test -s "$part" || exit 1
  if grep -Eq "^[[:space:]]*WEAVORA_(TURN_URLS|TURN_SECRET|GUEST_TURN)=" "$file"; then
    echo "已配置中转，请先检查现有配置，未作更改。" >&2
    exit 1
  fi
  backup=$(mktemp /root/accounts.before-turn.XXXXXXXX)
  cat "$file" > "$backup"
  echo "主站配置备份 $backup"
  printf "\n" >> "$file"
  cat "$part" >> "$file"
  printf "WEAVORA_GUEST_TURN=1\n" >> "$file"
'
```

**已有永久房间中转**，先备份原文件，确认同一组 TURN 地址满足临时邀请的主机名要求，使用 `sudoedit /etc/weavora/credentials/accounts.env` 加入一行 `WEAVORA_GUEST_TURN=1` 即可。不要重复写入密钥或配置项。复用外部 TURN REST 服务时，主站的 `WEAVORA_TURN_SECRET` 必须与 coturn 的共享密钥一致，长度 32–256 个可见 ASCII 字符。长期账号密码无法用来签发短期凭据。

**请在维护窗口重载。** 安装器管理的主站在宿主机执行以下命令，手工部署的 systemd 主站改用 `sudo systemctl restart weavora-center`。Docker 方式只需重建信令容器，安装器会自动处理。重启会中断信令并使临时房间号失效，保留有效的登录会话、账号和永久房间数据。临时组队请重新发号或分享邀请。当前版本已发出且仍有效的小队邀请可继续使用。

```bash
sudo weavora reload-accounts
sudo weavora status
```

如果原主入口使用 80，而宿主 Nginx 只在 18080 提供此站点，`status` 可能报告「本机 80 健康接口未返回 204」。请单独检查实际使用的 [18080 副入口](INSTALL.md#使用已有的宿主-nginx)。从允许访问的外网执行以下检查，确认返回码为 204，目录内的对应入口标为 `official: true`。无需为通过这项检查对外开放 80。

```bash
read -rp '主站公网 IPv4 ' CENTER_V4
curl -fsS -o /dev/null -w "%{http_code}\n" "http://$CENTER_V4:18080/healthz"
curl -fsS "http://$CENTER_V4:18080/v1/nodes"
```

### 授权与风险

- 每个主站的 `WEAVORA_TURN_URLS` 最多支持 8 个逗号分隔且显式带端口的地址，全部使用同一个 `WEAVORA_TURN_SECRET`。添加第二台可信中转机时，在生成命令加 `--share /root/turn.env` 复用第一台的私密片段。新片段只列出新机器的地址，请在主站合并 URL，两个字段各保留一行。共享密钥可用于签发整个中转池的凭据，仅限同一安全边界下的可信运维。
- 永久房间沿用账号接口，仅向当前联机房间的已登录成员发放有效期 10 分钟的凭据。[IP 测试模式](INSTALL.md#临时开启-ip-测试模式)的已登录房间使用同一配置。
- 临时组队入房时，要求房主和访客都支持中转且已双向转发信令，每对连接每端最多签发一次。入房后若两名访客直连失败且没有合适的队友转发，各自通过一次性连接向原中心申请。房主客户端核对双方均通过该中心加入且仍在线，自动批准，不需要玩家操作。中心信任当前房主的判断，无法独立验证名单或直连失败原因。每房最多同时等待 32 个请求，最长 5 秒。房主信令断开或被替换时清除待处理请求。
- 中心只向请求方返回有效期 180 秒的凭据。两种申请合计每个账号每 10 分钟 24 次，换房、切网络或切设备仍按同一账号计数。每个 IPv4 或 IPv6 /64 同期上限 288 次。临时组队的中转用户名按账号生成，区分共用同一出口的队友。离房会取消客户端待处理申请并关闭本地连接，已签发的凭据仍按原期限失效。更新中心与全部客户端后重新建房。
- WS 或 HTTP 明文传输可能泄露短期凭据并产生带宽费用。推荐使用可信 WSS 和 HTTPS，测试时限制明文入口来源。已签发的凭据在有效期内仍能使用，已有分配的生命周期由 coturn 管理。

### 回退

仅关闭临时组队时，注释 `WEAVORA_GUEST_TURN=1` 并重载。回退到不识别新字段的旧版主站前也要先移除此项。首次启用后若需恢复整份配置且没有其他更改，用前面记录的备份恢复，保留文件原权限，再重载。

```bash
read -rp '主站配置备份完整路径 ' BACKUP
sudo sh -ec '
  file=/etc/weavora/credentials/accounts.env
  test -f "$1" && test -s "$1" && test ! "$1" -ef "$file" || exit 1
  cat "$1" > "$file"
' sh "$BACKUP" &&
  sudo weavora reload-accounts
```

若需停止所有新凭据签发，也可注释三项配置并重载。确认流量结束后用 `sudo systemctl disable --now weavora-turn` 停用独立实例，收回专用端口规则。保留原有 `coturn.service`、Docker 数据卷和其他业务。轮换密钥时重新生成到全新私有目录，在维护窗口同步替换所有可信中转机与主站两处密钥，重启并复测。妥善保管备份，清理过期片段和临时副本。

## 5. 验收

本机已用 coturn 4.6.1 的独立回环进程验证匿名、错误签名和过期凭据的分配请求被拒绝、有效短期凭据可以分配，回环、私网、云元数据、自定义管理网和组播的权限请求均被拒绝。另用自签测试证书验证了端口预检、证书私钥匹配与本机 TLS 握手。测试使用临时配置，不开放公网端口。可在源码根目录复测。

```bash
TURN_SERVER=/usr/bin/turnserver python3 -B server/check/test_turn_config.py -v
python3 -B server/check/accounts.py /路径/weavora-signald
python3 -B server/check/guest_turn.py /路径/weavora-signald
```

1. 双方使用同版客户端，在两个网络上分别试临时邀请、九位号审批和小队邀请确认加入。进同一组队房间，分别开启游戏联机，关闭联机后确认仍能通话。需要核对连接线路时，打开[开发模式](ACCOUNTS.md#开发模式自检)。
2. 在受控网络中限制双方直连，保留信令和 TURN 所需端口。在开发模式核对两端中转线路，再验证双向文字、语音和游戏联机。若只重试直连，先查登录主站、双方版本、临时组队开关、主机名和配额。看到中转尝试却连不上时，检查时钟、共享密钥、云安全组、主机防火墙、映射及中转端口段。
3. 恢复直连条件后，保持通话，确认客户端自动切回直连并释放中转带宽。再检查长时间转发、证书续期、告警和费用。健康检查和配置校验无法替代跨网验收。
