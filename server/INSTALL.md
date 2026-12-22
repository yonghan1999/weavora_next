# 织界 0.6.0 Alpha6 · 信令服务一键部署

由主机管理员在 Linux 主机上执行。支持 AMD64 和 ARM64，安装器使用 Bash、Python 3.10 以上和系统 CA，无需 Node.js 或 Rust 编译环境。

- **直接安装**使用 apt 和 systemd，推荐 Debian 12 / 13 或 Ubuntu 22.04 / 24.04。
- **Docker 安装**使用本机 Docker Engine 和 Compose v2 插件。先确认 `sudo docker info`、`sudo docker compose version` 可用，且本机套接字为 `/var/run/docker.sock`。脚本不会安装或重启 Docker 引擎。

## 启用中心账号与升级

**当前客户端必须部署中心。** 普通节点不提供邮箱登录，配置了反向代理的独立节点拒绝房间连接。不要把旧节点入口发给玩家。升级时请使用[同版中心与客户端](#升级和回退)。从 Alpha4 升级可保留原入口、端口和符合以下要求的代理配置。自定义代理对 `/ws` 和 `/numbers` 也必须覆盖来源和协议。IP 测试时两条路径均须保留原始 Host 含非默认端口，并核对请求端口与外部监听端口。无需域名，仍需配置邮箱。

1. 日常登录使用可信 HTTPS 及 WSS，支持域名或带可信证书的 IP。普通节点不提供账号、房间或好友接口。已有宝塔 HTTP 站点，想先试登录时可[临时开启 IP 测试模式](#临时开启-ip-测试模式)。安装器不自动配置 SMTP 或 TURN。需要备用中转时，随附的 [TURN 配置工具](TURN.md) 可用于主站、普通节点旁或独立主机。
2. 旧版中心升级前，在维护窗口停服并按[升级和回退](#升级和回退)备份完整数据与配置。密码登录需同步升级主站与客户端，原验证码账号通过「忘记密码？」设置首个密码。使用本次解压目录内的新版脚本执行 `sudo bash install.sh update --bundle "$PWD"`，使服务定义和管理程序同步更新。旧版安装器的 `weavora update` 只替换二进制和心跳脚本，即便已更新程序，仍可执行一次本版脚本。使用已有 Nginx 时请检查新片段，检查配置通过后再重载。自定义片段请按下文手工合并。准备改用域名时再看[给已有 IP 中心增加域名](#给已有-ip-中心增加域名)。
3. 首装或需要调整发信配置时，按[账号与邮件](ACCOUNTS.md)填写 `sudoedit /etc/weavora/credentials/accounts.env`，执行 `sudo weavora reload-accounts`。重启会清空当前信令连接、临时主持资格和未使用的验证码。已入房成员需要留意连接状态。永久房间和账号数据保存在中心私有目录或项目的 `_state` 卷中。
4. 用 `sudo weavora status` 检查服务，再从客户端走完收码注册、退出、密码登录和建房流程。若暂不启用发信，可保留默认注释模板，已有密码的账号仍可登录。另见 [TURN 部署](TURN.md)。

**临时组队的中转默认关闭。** 请先更新中心和双方客户端，再按 [TURN 部署](TURN.md) 配置独立的 coturn、共享密钥、限额和 `WEAVORA_GUEST_TURN=1`。Docker 和宿主 Nginx 的组合仍在宿主机编辑 `/etc/weavora/credentials/accounts.env`，沿用 `/ws` 交换临时凭据。使用前须先完成邮箱登录。九位号通过审批后的邀请也要使用支持中转的中心。

## 升级和回退

1. **停服备份**。保留当前主站程序和匹配的客户端。备份配置、凭据、代理片段及完整私有数据目录或 Docker 的 `_state` 卷，包含 SQLite 日志、`accounts.sqlite3`、已启用的 `accounts-ip-test.sqlite3` 和节点登记。核实备份可读，限制访问。[离线备份工具](ROOMS.md#主站备份和恢复)只导出常规库，副本会剔除会话、邀请、待审申请和未兑换主题码。
2. **同版切换**。使用同一构建的 Alpha6 安装包更新主站和客户端。版本号从 1.3.0 Alpha5 改为 0.6.0 Alpha6。首次跨编号升级请在已校验的新版附件目录执行 `sudo bash install.sh update --bundle "$PWD"`。自动更新保留降级保护，不会把旧的 1.x 构建当成新版。主站打开原库时自动为缺号的账号分配[8 位玩家 ID](ACCOUNTS.md#玩家-id)，保留原账号、有效会话、小队、成员、权限、好友和历史待审记录。旧版用于申请的小队邀请全部失效，请房主或管理员重发。新邀请确认后直接入队，不再产生待审记录。临时号码、活动入口、未保存的消息和附件随重启失效。
3. **验收**。先限制外部访问，确认加载了正确的数据卷和入口。用同版客户端核对既有账号和成员关系，验证 8 位 ID 查找、接受好友请求、旧邀请失效、新邀请确认入队和语音房联机。主站重启后，玩家 ID 和小队成员应保持不变。
4. **回退**。先隔离入口、停服并另存当前数据。安装器的 `rollback` 只切换程序，不能恢复数据或配置。需要恢复旧状态时，使用对应版本的程序、客户端、配置和已核实的完整备份，在独立目录或卷验证。核对备份后新增或撤销的成员、密码、会话、邀请和节点权限，防止旧凭据重新生效。恢复分配玩家 ID 之前的快照会丢失此后发放的号码。确认差异已处理后再开放访问。

## 使用已有的宿主 Nginx

适用于 Debian 宿主机的 Nginx 已经占用 80 和 443，Docker 运行信令的场景。将同一构建的 `Weavora-signald-Linux.zip` 解压到空目录，进入该目录执行 `sha256sum -c SHA256SUMS.txt`。可以直接在这里运行附带的 `install.sh`。如果已进入校验过的单架构 tar 包解压目录，请改用 `sha256sum -c SIGNAL-SHA256SUMS.txt`。菜单 10 的预览应显示「安装时无需访问 Docker Hub」。

### 首次安装

**官方中心默认使用 `wss://api.weavora.nullptr.work/ws`。** 只有该域名的管理员应使用默认值。自建中心请将 `--host` 改为自己控制的域名或公网 IP。先将域名解析到服务器，在宿主机配置匹配的可信证书。菜单选 `10 → 1 → 1`，副入口留空。也可以运行以下命令。

```sh
bash install.sh install-center --nginx --dry-run
sudo bash install.sh install-center --nginx
```

若需要同时测试明文 IP 入口，可在首次安装时改用以下命令。示例中域名走 HTTPS / WSS，IP 走 HTTP / WS。两个入口共用部署目录，但明文 IP 测试和加密主站的登录、房间和九位号均隔离。仅部署明文 IP 时，使用 `install-center --nginx --insecure --host 101.42.1.164` 并在宿主机配置端口 80。如只对测试者开放 18080，请在安装命令加 `--alias ws://101.42.1.164:18080/ws`，再按下文启用该端口的测试开关并配置发信。普通节点用 `install-node`，不填 `--alias`。

```sh
sudo bash install.sh install-center --nginx --host api.weavora.nullptr.work \
  --alias ws://101.42.1.164:18080/ws
```

安装器的主入口按协议使用 443 或 80，副入口可带自定义端口。已有安装保留原配置。**仅修改 Nginx 的监听端口不会更新中心目录。** 使用九位号时，`/v1/nodes` 中的官方入口必须与客户端选择的协议、地址和端口一致。

`--nginx` 已包含 Docker Compose。只检查并绑定 `127.0.0.1:8765`，安装器不会接管 80、443，不启用 Caddy 代理，不修改 Nginx 站点，也不签发证书。有本地附件和所需依赖时，安装中心、普通节点均无需拉取镜像。安装器用 `docker image import` 在本机创建最小镜像，以非特权用户运行只读挂载的静态信令程序，保留中心的 `_state` 数据卷。安装成功仅代表回环后端可用。

### 给已有 IP 中心增加域名

适用于菜单 10 安装的中心，原主入口是 `ws://101.42.1.164/ws`，现在希望玩家统一用 `wss://api.weavora.nullptr.work/ws` 登录和联机。请换成你管理的 IP 和域名。安装器把原主机名与数据卷绑定，升级保留原地址，卸载后直接换 `--host` 也会被拒绝。可以保留 IP 主入口，增加域名副入口。两个入口指向同一主站，**加密副入口支持邮箱登录、永久房间、好友、网页邀请与临时房间号**。

1. 运行 `sudo weavora status`，记录角色 `center`、原主入口、已有副入口及 Docker 项目名。如果目录已列出目标 WSS 官方入口，只需按上文升级并配置域名站点，跳过卸载。每个中心最多有两个官方入口。若必须保留已有的其他副入口，请先停止本次切换。已有第三方节点时，按[节点管理](REGISTRY.md)确认目标地址没有重复登记，已批准节点不超过 63 个。
2. 在宝塔准备独立域名站点和可信证书。安排维护窗口，通知玩家临时号码和在线入口将重置。备份站点配置、`/etc/weavora`、`/opt/weavora` 和已停服的原项目 `_state` 卷，保护好凭据。已有账号库的主站另见[数据库备份](ROOMS.md#主站备份和恢复)。旧版没有账号库时请保留整个卷，包括节点审核记录。恢复原服务后继续。
3. 在本版附件目录逐条执行。先预览重装参数，再用新版脚本升级现有中心，使旧的托管 HTTPS 片段和账号挂载同步更新。核对版本为 0.6.0。预览不会检查原安装记录或端口。

   ```sh
   bash install.sh install-center --nginx --insecure --host 101.42.1.164 \
     --alias wss://api.weavora.nullptr.work/ws --bundle "$PWD" --dry-run
   sudo bash install.sh update --bundle "$PWD"
   ```

4. 从旧站点暂时移除织界的 `include`，检查并重载 Nginx。若修改过 `/etc/weavora/nginx-ws.conf` 或 `nginx-wss.conf`，先将自定义文件移至私有备份目录，重装后对照新片段合并。安装器会拒绝覆盖不同内容。确认备份可用，再逐条执行下列两步。卸载自动保留项目和数据卷，核对提示中的项目名与原项目一致后再重装。不要删除安装记录、清理卷或执行 `docker compose down -v`。

   ```sh
   sudo weavora uninstall
   sudo bash install.sh install-center --nginx --insecure --host 101.42.1.164 \
     --alias wss://api.weavora.nullptr.work/ws --bundle "$PWD"
   ```

5. 按下文配置域名站点和 IP 站点。这里的 `--insecure` 只指定旧 IP 主入口使用 HTTP。安装器通过本机 80 端口和 IP 主机名检查它，可以将该站点限制为仅本机访问。域名使用 443。检查项目名及 `/v1/nodes`，前两项应依次是原 IP 和新域名，均为 `official: true`。按[账号与邮件](ACCOUNTS.md)配置 SMTP，全员把中心切到域名 WSS 地址，重新分享邀请。

**原先只在宝塔监听 18080 的情况**。若 `status` 打印的主入口是 `ws://101.42.1.164/ws`，它检查的是 80，可能在入口检查时报错。迁移后目录里没有 `ws://101.42.1.164:18080/ws`，不能再用这个地址申请九位号。上面的[域名主入口加 18080 副入口](#首次安装)方案只适用于新主站。已有数据的安装请勿删除安装记录来绕过地址检查。

### 镜像拉取超时后重试

旧版脚本在菜单 10 也会为 `init` 拉取 Caddy 工具镜像。如果首次安装在这一步失败且已自动清理，保留原安装记录和数据卷，使用完整的 0.6.0 附件按上文重试。不要把新版脚本和旧版程序包混用。

菜单 9 和普通节点主动注册、运行心跳仍需启动含命令行工具的 Caddy 镜像。安装器使用本机 Docker 守护进程的镜像源。可用 `sudo docker --host unix:///var/run/docker.sock info --format '{{json .RegistryConfig.Mirrors}}'` 检查已加载的配置。出现 Docker Hub 超时也可能是镜像源失败后回退。可在本机用 `sudo journalctl -u docker --since "30 min ago" --no-pager` 查看当时的请求错误，勿公开含凭据的日志。

### 配置站点

使用现有配置时请先备份。将生成的 `include` 放在对应的 `server` 块中，每个块从 `nginx-ws.conf` 和 `nginx-wss.conf` 中选一种。临时测试登录时另加 [IP 测试片段](#临时开启-ip-测试模式)。已有同名站点应合并，避免重复的 `server_name` 和 `location`。

**宝塔域名站点**。在「网站 → 添加站点」添加独立域名 `api.weavora.nullptr.work`，已有该站点时打开「设置」。在「SSL」中配置匹配的证书及完整证书链，启用 HTTPS。若同一站点也监听 80，开启强制 HTTPS。进入「设置 → 配置文件」，在该域名的 `server { ... }` 内、所有 `location` 块外加入以下一行。保留原有的 `listen 443 ssl` 和证书配置。无需再在「反向代理」里添加整站转发。其他宿主 Nginx 也用同样的片段。

```nginx
include /etc/weavora/nginx-wss.conf;
```

加密入口会接管精确根路径 `/` 提供邀请页。IP 加密入口需有包含对应 IP 的有效证书，并保证无 SNI 时也能返回正确证书。

**可选的明文入口**。以下示例对应 `ws://101.42.1.164:18080/ws` 副入口，请放通对应 TCP 端口。若明文 IP 使用主入口，改为 `listen 80;`。保留原有域名站点的 HTTPS 跳转，明文 IP 站点不要强制跳转。

```nginx
server {
    listen 18080;
    server_name 101.42.1.164;
    include /etc/weavora/nginx-ws.conf;
    location / { return 404; }
}
```

若按上文为旧 IP 中心增加域名，仅保留本机入口检查时，可在独立的 IP 站点使用 `listen 80;`，并在该 `server` 块的 `include` 前添加 `allow 127.0.0.1;` 和 `deny all;`。仅对这个 IP 站点生效，勿加到域名站点或已有其他业务的站点中。请勿为此额外开放公网明文端口。

两份片段都代理 `/healthz`、`/ws`，中心还代理 `/numbers`、`/v1/nodes`。明文片段保留原首页，禁止另外用宽泛的反代规则把管理接口或邀请页暴露到 HTTP。仅 HTTPS 中心片段代理注册与心跳，同时放行 `/v1/account/`、`/v1/rooms/`、`/v1/social/` 的 POST 和 OPTIONS 请求，保留 Authorization。已有自定义片段请按新版生成内容合并这三条前缀，覆盖 `X-Forwarded-Proto` 和 `X-Forwarded-For`，关闭缓存和访问日志。Nginx 需能从宿主机访问回环后端，请勿开放公网 8765。

**检查和重载**。宝塔常见安装可用 `sudo /www/server/nginx/sbin/nginx -t` 检查，成功后在「软件商店 → 已安装 → Nginx → 设置 → 服务」重载配置。菜单名称可能随面板版本变化。使用发行版 Nginx 时执行 `sudo nginx -t && sudo systemctl reload nginx`。再执行以下检查。

```sh
sudo weavora status
curl -fsSi https://api.weavora.nullptr.work/healthz
curl -fsS https://api.weavora.nullptr.work/v1/nodes
curl -fsSi -X OPTIONS -H 'Origin: http://127.0.0.1:38261' \
  -H 'Access-Control-Request-Method: POST' https://api.weavora.nullptr.work/v1/account/me
# 仅在启用示例中的明文副入口时测试
curl -fsS http://101.42.1.164:18080/v1/nodes
```

`status` 检查本机回环后端和主入口，副入口需单独核验。请从另一网络检查每个对外开放的入口，健康接口应返回 204，目录应列出已声明的中心地址。账号预检应返回 204，且 `Access-Control-Allow-Origin` 为 `http://127.0.0.1:38261`。双方用同版客户端登录同一主站。先测试临时房间发号与审批，再测试小队邀请、确认入队和重新进入。WSS 中心不会将访客自动转至 WS 房间。

**明文风险**包括目录、房间号、连接元数据和恢复凭据可能被截获或篡改。用可信渠道独立核对六位校验码。WS 入口的临时房间可在客户端使用完整邀请或二维码，双方须登录完全相同的主站地址和端口。需要 HTTPS 网页邀请或第三方注册时请启用可信 TLS 入口。普通节点用 `sudo weavora register` 向 `https://api.weavora.nullptr.work` 登记，或用 `--center https://join.example.org` 指定其他中心。中心地址只接受 HTTPS 站点地址，不带结尾斜杠或路径，重复登记使用原地址。

卸载会保留数据和 Nginx 片段。请在停用前从站点移除对应 `include`，检查配置并重载 Nginx。勿把未使用的代理规则留给其他回环服务。更新时会同时检查主站凭据挂载和托管 HTTPS 片段，保留自定义站点。需要增减副入口时，先备份配置与数据，在维护窗口按原角色、主机和安装方式卸载并重装，复用原数据卷。

### 临时开启 IP 测试模式

适用于菜单 10 安装的中心。下例复用宝塔的 `101.42.1.164:18080`，其他主站请换成自己的公网 IP 和端口。**默认关闭。明文传输可能泄露邮箱、验证码、登录凭据和私信。** 请使用专用测试邮箱，建议在防火墙将测试端口限于参与者的公网地址。测试账号、好友和保存的房间与正常账号分开。

1. **确认入口和版本。** 运行 `sudo weavora status`。角色应为 `center`，主入口或官方副入口必须完整匹配 `ws://101.42.1.164:18080/ws`。若主入口使用 80、宝塔只监听 18080，`status` 可能在检查 80 时失败，请另查 `curl -fsS http://101.42.1.164:18080/v1/nodes`，确认目标地址标有 `official: true`。仅改 Nginx 监听端口不会添加副入口。客户端和主站都要使用带此开关的构建。缺少 `/etc/weavora/nginx-ip-test.conf` 时，先按[升级步骤](#启用中心账号与升级)用新包里的 `install.sh update` 更新，无需卸载。

2. **打开主站开关。** 用 `sudoedit /etc/weavora/credentials/accounts.env` 配置[发信邮箱](ACCOUNTS.md#开通邮箱登录)，同时加入下面这一行，文件中只保留一条生效的配置。保存后运行 `sudo weavora reload-accounts`。重启会中断信令，临时房间号失效。如果地址填错导致启动失败，注释该行后重载。

   ```ini
   WEAVORA_IP_TEST_CENTER=ws://101.42.1.164:18080/ws
   ```

3. **放行测试接口。** 在宝塔「网站 → 对应 IP 站点 → 设置 → 配置文件」找到 `listen 18080;` 所在的 `server` 块。保留原来的第一行，在所有 `location` 块外追加第二行。不要在其他站点引用测试片段，公网端口要和 Nginx 监听端口相同。

   ```nginx
   include /etc/weavora/nginx-ws.conf;
   include /etc/weavora/nginx-ip-test.conf;
   ```

   运行 `sudo /www/server/nginx/sbin/nginx -t`，通过后在宝塔重载 Nginx。从允许访问的网络执行以下检查，无需发送邮箱或验证码。预期返回 `204` 且 `Access-Control-Allow-Origin` 为 `http://127.0.0.1:38261`。

   ```sh
   curl -sSi -X OPTIONS -H 'Origin: http://127.0.0.1:38261' \
     -H 'Access-Control-Request-Method: POST' \
     http://101.42.1.164:18080/v1/ip-test/account/me
   ```

   若返回 `404`，检查是否在正确的站点引用了测试片段。若返回 `403`，检查端口、主站开关和[测试账号说明](ACCOUNTS.md#ip-测试账号)中的代理设置。

4. **两人试用。** 使用与主站同版的测试包。构建时给 `npm run build` 设置环境变量 `VITE_WEAVORA_TEST_CENTER`，值与上面的 WS 地址完全一致。常规包不设置此变量。要手动切换，在登录页打开设置，或在大厅进入「设置 → 通用设置」，在 3 秒内连点 5 次版本号，选择「进入开发模式」，核对预填的测试 IP 和端口，按需修改并确认切换。关闭设置会隐藏工具，选中的服务器会保留。开发模式里的「检测主站」不会发送登录凭据。普通邀请和旧的访客设置不会启用测试登录。

   两边共用注册、邮箱密码登录、忘记密码和保持登录页面。旧测试用户通过「忘记密码？」验证原邮箱后设置密码。只用独立测试密码和标有 `[IP TEST]` 的验证码。明文连接可被监听，测试凭据可被重放。

   两人用不同测试邮箱登录同一入口，复制 8 位 ID 添加好友，对方同意后由队长发送小队邀请。受邀人核对队名并点「确认加入」，退出再登录检查小队是否保留。明文入口不提供网页邀请。需要测试服务器中转时另行[部署 TURN](TURN.md)。

**测试结束。** 退出测试账号，移除宝塔中的 `nginx-ip-test.conf` 引用，保留 `nginx-ws.conf`。检查并重载 Nginx。注释 `accounts.env` 中的 `WEAVORA_IP_TEST_CENTER` 后再运行 `sudo weavora reload-accounts`，确认上述预检不再放行。测试库和未过期会话保留。仅停服不会撤销已发出的登录凭据。日常联机请用可信加密入口。

## 首次安装托管 TLS 服务

以下方式会占用 80 和 443，请使用专用主机。部署完成后，将客户端中心设置为证书匹配的 `wss://主机/ws`。

1. 确认自己控制目标公网 IP。使用域名时，先让所有 A 和 AAAA 记录指向这台主机。校准系统时间，在云安全组及主机防火墙放通入站 TCP 80 和 443。80 用于签发和续期，443 用于 HTTPS 和 WSS。Rust 只监听 `127.0.0.1:8765`，请勿对外开放。
2. 将可信的 `Weavora-signald-Linux.zip` 解压到自己的空目录。进入该目录执行下列命令。保留同目录的压缩包和清单，脚本会自动选架构，无需手工解开 tar 包。

```sh
sha256sum -c SHA256SUMS.txt
bash install.sh install-center --dry-run
sudo bash install.sh
```

3. **Docker 安装先选 `9`，再选角色**。直接安装可直接选角色。**默认中心**选 `1`，在公网地址处回车使用 `api.weavora.nullptr.work`。只有该域名的管理员适合使用这个默认值。**自建信令节点**选 `2`，填写自己的公网 IP 或域名，不带协议、路径和端口。输入证书联系邮箱，核对信息和 [Let's Encrypt 服务条款](https://letsencrypt.org/repository/) 后确认。安装完成会打印 WSS 地址。
4. 运行 `sudo weavora status`。从另一网络验证 HTTPS 健康检查、WSS 建房和加入。中心还需检查目录与九位号审批。示例命令仅适用于已部署的默认中心。

```sh
curl -fsSi https://api.weavora.nullptr.work/healthz
curl -fsS https://api.weavora.nullptr.work/v1/nodes
```

健康接口应返回 HTTP 204，目录首项应为官方节点。中心本身也能独立提供信令。其他地址的中心不会自动改写客户端内置入口。信令只协助协商，不能保证任意网络间都能打洞。

## Docker 与 Caddy 安装

解压同一份附件进入目录后，也可直接用下列命令。前两行演示预览和安装中心，第三行供另一台安装普通节点的主机使用。

```sh
bash install.sh install-center --docker --dry-run
sudo bash install.sh install-center --docker
sudo bash install.sh install-node --docker --host node.example.org
```

- 安装器以校验过的静态程序启动独立信令容器，Caddy 代理单独运行。只发布 TCP 80、443，明文 8765 留在容器的回环网络内。首次需能从 Docker Hub 拉取按摘要固定的 Caddy 2.11.9 Alpine 多架构镜像，并能访问 Let's Encrypt。公网 IP 使用 `shortlived` 证书，域名使用普通证书。Caddy 负责签发和续期，保持 80 可达。
- `sudo weavora` 自动识别安装方式。状态、日志、注册、更新、回滚及卸载使用同一套菜单。注册前不会启动心跳，注册后心跳容器只读访问凭据。管理员可在中心本机执行以下命令，将末尾的 `list` 替换为[审核命令](REGISTRY.md)即可审批。

```sh
sudo docker compose -f /opt/weavora/compose.yaml exec -T signal /weavora-signald -registry /state list
```

- 用 `sudo weavora status` 查看独立项目名和容器状态。备份 `/etc/weavora/install.json` 和该项目的 `_state`、`_certs`、`_config` 命名卷。卷分别保存审核记录或申请凭据、证书和代理配置。备份时限制访问，勿公开私钥与心跳凭据。卸载保留这些卷及安装记录，按原方式、角色和地址重装后可复用。请勿执行 `docker compose down -v` 或清理这些卷。
- 同一主机只管理一套安装。直接安装和 Docker 的数据位置不同，脚本不会自动迁移。已使用手工 Compose 的主机请先核对端口与存储。手工示例的 `.env` 和项目不受安装器管理。

## 管理和更新

安装后用 `sudo weavora` 重开菜单，或执行单条命令。下表的参数也可以传给 `sudo bash install.sh`。省略 `--yes` 时，变更前会请求确认。自动申请证书时使用 `--yes` 须同时提供 `--email`，并表示已同意证书服务条款。

| 菜单 | 命令 | 效果 |
| --- | --- | --- |
| 1 | `sudo bash install.sh install-center --email ops@example.org` | 安装中心、目录和房间号服务，可用 `--host` 改地址 |
| 2 | `sudo bash install.sh install-node --host node.example.org --email ops@example.org` | 安装独立节点，默认不提交申请 |
| 3 | `sudo weavora register` | 向默认 HTTPS 中心登记公开地址，启用每 30 秒一次的心跳。再次执行复用本节点凭据 |
| 4 | `sudo weavora update` | 校验并切换信令程序和心跳脚本，可用 `--bundle /路径/Weavora-signald-Linux.zip` 指定包 |
| 5 | `sudo weavora rollback` | 回到上一次成功切换前的程序。上次切换意外中断时，恢复最后通过检查的程序 |
| 6 | `sudo weavora status` | 查看角色、地址、版本，检查服务及对应入口。直接安装还检查续期计时器。中心同时检查目录 |
| 7 | `sudo weavora logs` | 查看最近 100 条服务日志 |
| 8 | `sudo weavora uninstall` | 停止并删除托管服务、管理命令和程序，保留原证书与数据 |
| 9 | `sudo bash install.sh install-center --docker` | 使用 Docker 和 Caddy 托管 HTTPS，普通节点将 `install-center` 换成 `install-node` |
| 10 | `sudo bash install.sh install-center --nginx` | 使用 Docker 和已有宿主 Nginx。默认 HTTPS，加 `--insecure` 使用 HTTP，可为中心指定 `--alias` |

- 申请后只把申请 ID 和公开地址交给管理员。管理员核实控制权后，按[节点管理](REGISTRY.md)在中心本机审批。直接安装时管理命令使用完整路径，例如 `sudo -u weavora /opt/weavora/current/weavora-signald -registry /var/lib/weavora list`。心跳日志中 `pending` 表示待审，`online` 表示已上线。心跳会检查自己的公网健康地址，主机也要能访问该地址。403 时应联系管理员核对登记状态。
- 切换前安排维护窗口。重启会断开信令，中心内存中的房间号失效，需要房主重新分享邀请。重启或健康检查失败会尝试恢复原程序。切换更新信令程序和心跳脚本。运行新的安装器还会同步管理程序、中心凭据挂载和未修改过的托管 HTTPS 片段，保留证书与审核数据。Alpha 期间客户端和服务端请使用同一构建。
- 计划停用公开节点时，请联系中心管理员撤销登记。直接安装卸载后保留系统依赖、服务账号、`/etc/weavora/acme`、安装记录、`/var/lib/weavora` 和 `/var/lib/weavora-proxy`。备份要保护私钥和注册凭据。按原角色和地址重装，普通节点需要再次选择注册来启用心跳。中断在首次安装期间时，可用原附件中的 `sudo bash install.sh uninstall` 清理后重试。

## 包来源和故障排查

- `--dry-run` 预览操作并校验指定的本地包，不安装、不联网或申请证书。正式安装时才检查端口、已有服务与账号，遇到冲突请先检查原有配置。脚本不会停用其他站点，也不会修改防火墙。已有手工或 Docker 部署请先备份，避免混用。
- `--bundle` 接受可信的 Linux 附件 ZIP、解压目录、带同目录清单的 tar.gz 或完整的单架构解压目录。单架构目录中有 `SIGNAL-SHA256SUMS.txt`。本地清单可检测文件损坏，请从可信渠道取得安装器和附件。
- 初装优先使用同目录的构建包。仅使用独立安装脚本或执行无参数的 `update` 时，从 GitHub 查询 main 最近成功且附件有效的推送构建。匿名下载通过 nightly.link 获取附件并比对 GitHub 提供的 SHA-256。也可用具有 Actions 只读权限的 `GH_TOKEN` 直接从 GitHub 下载。不会自动降级。访问受限或构建过期时请指定本地包。
- 直接安装即使指定了本地信令包，初装仍需联网访问发行版软件源、GitHub 的 Caddy 发行包、PyPI 和 Let's Encrypt。使用专用 Caddy 2.11.9 和 Certbot 5.4.0 虚拟环境。安装器校验 Caddy 归档摘要，按 IP 或域名申请证书。程序位于 `/opt/weavora`，服务分别由 `weavora` 与 `weavora-proxy` 账号运行。
- IP 短期证书有效期约六天。Docker 安装可用 `sudo weavora logs` 检查 Caddy 自动续期。以下步骤只适用于直接安装。

  `weavora-renew.timer` 每六小时检查一次，另有最多 30 分钟的随机延迟。换证前校验信任链、地址和代理配置，再重载 Caddy。安装后可运行 `sudo /usr/bin/python3 -I /opt/weavora/tls.py dry-run` **联网测试续期**。用 `systemctl list-timers weavora-renew.timer`、`sudo journalctl -u weavora-renew.service` 和实际在线证书检查结果。签发失败时先检查 80 端口、路由、DNS 与系统时间，避免反复请求触发 CA 限流。
