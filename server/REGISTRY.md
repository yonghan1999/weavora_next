# 织界 0.6.0 Alpha6 · 公共信令节点管理

本版客户端仅连接登录的中心。以下第三方节点注册指引只供旧目录维护，独立节点不提供玩家登录或房间连接。运营公共目录、九位房间号和[账号服务](ACCOUNTS.md)的中心需加上 `-registry`、`-public`。常规客户端默认使用 `wss://api.weavora.nullptr.work/ws`。需要核对或切换入口时打开[开发模式](ACCOUNTS.md#开发模式自检)。使用 TLS 时需要可信证书。

## 启动一个中心

按[部署指南](README.md)选择代理。已有宿主 Nginx 可选菜单 10。中心进程也提供普通信令，所以只部署这一个节点就可以工作。使用[一键部署](INSTALL.md)时直接安装选 `1`，管理命令中的 `weavora-signald` 使用完整路径 `/opt/weavora/current/weavora-signald`。Docker 安装选 `9 → 1`，审核时用 `sudo docker compose -f /opt/weavora/compose.yaml exec -T signal /weavora-signald -registry /state list`，按下文将 `list` 换成具体命令。手工部署可用随包的 `weavora-center.service`。如手动启动，先为专用服务用户准备权限为 0700 的私有持久目录，再以该用户执行以下命令。

```sh
weavora-signald -listen 127.0.0.1:8765 -trusted-proxy 127.0.0.1 \
  -registry /var/lib/weavora -public wss://api.weavora.nullptr.work/ws \
  -alias ws://101.42.1.164:18080/ws
```

示例中两条地址都必须由管理员控制，代理到同一服务。只使用一个入口时去掉 `-alias`。检查 `/v1/nodes`，主入口排第一，副入口排第二，均标为 `official: true`。客户端只选用户配置的那个中心入口，另一个不参与随机选点。通过 WSS 中心申请加入时，客户端拒绝连接明文房主节点。请使用同一协议测试。

代理应转发 `/healthz` 和 `/v1/nodes`，为 `/ws` 和 `/numbers` 启用 WebSocket 升级，覆盖 `X-Forwarded-For` 和 `X-Forwarded-Proto`，保留带端口的原始 Host。仅在 HTTPS 站点转发 `/`、`/v1/register` 和 `/v1/heartbeat`。不要记录请求体、凭据、WebSocket 消息或响应体。只有明文入口时，需按[IP 测试说明](INSTALL.md#临时开启-ip-测试模式)启用测试账号才能登录、建房及发号，注册和重设密码还需配置发信，注册新节点需先开通 HTTPS。

## 第三方运营者申请

使用[一键部署](INSTALL.md)时选 `2` 直接安装普通节点，或用 `9 → 2` 或 `10 → 2` 通过 Docker 安装普通节点，从外网验证通过后运行 `sudo weavora register --center https://join.example.org`，换成中心真实的 HTTPS 地址。省略 `--center` 默认连接 `https://api.weavora.nullptr.work`，需有效域名证书。该命令完成下方前两步并托管心跳，请继续按第 3 步提交 ID。直接安装的凭据保存在 `/var/lib/weavora/registration`，Docker 安装保存在项目的 `_state` 命名卷中，请勿重复手工申请。

1. 在自己的服务器按[部署指南](README.md)运行普通的 Rust 服务及 TLS 代理。无需开启注册中心。WS 使用 HTTP 健康检查，WSS 使用 HTTPS 健康检查。以 WSS 为例，确认 `https://node.example.org/healthz` 返回 HTTP 204，可信证书有效，`wss://node.example.org/ws` 可从公网使用。
2. 使用 Linux、POSIX shell、GNU stat、sed 和 curl 7.55 或以上版本执行下列命令。替换示例域名，准备仅运营者可写的父目录，最后一级目录须尚不存在。脚本会创建私有目录，保存节点地址和心跳凭据。不要提交此目录、复制凭据到命令行或把它放入网站根目录。

```sh
sh register-node.sh apply https://join.example.org wss://node.example.org/ws /var/lib/weavora/registration
sh register-node.sh once /var/lib/weavora/registration
sh register-node.sh run /var/lib/weavora/registration
```

3. `apply` 输出申请 ID。将 **ID 和公开地址** 通过双方约定渠道交给中心管理员，切勿发送 `header` 文件。配合管理员证明服务器控制权。申请最多保留 7 天。
4. `once` 用于检查单次心跳。`run` 约每 30 秒检查本节点公开的健康接口（WS 用 HTTP，WSS 用 HTTPS），成功后才向登记时的中心发心跳。建议用系统服务托管 `run`，使用和申请时相同的用户。正常待审输出 `pending`，已批准输出 `online`。网络或证书故障时下一轮重试，HTTP 403 会退出，请核实申请是否已被拒绝、撤销或过期。停用服务器时先停掉心跳，再联系管理员撤销登记。

公共地址接受标准小写 `ws://host/ws` 和 `wss://host/ws`，允许公网 IPv4、方括号内的规范公网 IPv6、ASCII 公网域名和非默认端口。省略各自默认的 80 或 443 端口，不能带用户名、密码、查询串或片段。若地址或心跳凭据需要更换，请让管理员先撤销原记录，使用新的私有目录重新申请。

## 管理员审核

中心运行期间，在中心主机以服务用户通过本地 Unix 套接字操作。以下四条命令分别演示列出申请、批准待审申请、拒绝待审申请和撤销已批准节点。请按实际情况执行，替换示例 ID。

```sh
sudo -u weavora weavora-signald -registry /var/lib/weavora list
sudo -u weavora weavora-signald -registry /var/lib/weavora approve 0123456789abcdef
sudo -u weavora weavora-signald -registry /var/lib/weavora reject 123456789abcdef0
sudo -u weavora weavora-signald -registry /var/lib/weavora revoke 23456789abcdef01
```

- `pending` 为待审，`expired` 为申请已过期，下一次成功写入时清理。批准后要有有效心跳才能从 `offline` 变成 `online`。拒绝和撤销会删除登记，使原凭据失效。管理命令不经 HTTP，不需要也不应将管理套接字暴露到公网。
- **先核实控制权和可信度**。登记只证明有人提交了一个地址，心跳只证明其持有凭据。不同申请可以填写同一网址，核对精确的 ID。要求运营者在对应域名的 DNS TXT 或该站 HTTPS 指定路径临时发布申请 ID 和管理员刚生成的随机挑战值。确认解析到公网、WSS 的证书有效性、IPv4 可达性、WebSocket 协议、服务来源、限流和隐私做法。若可从该节点打开邀请页，页面脚本能读取 URL 片段中的凭据，审核还应检查页面源码及第三方脚本。定期复查，失去信任时立即撤销。中心不会自动访问申请者提交的网址。
- `list` 仅表示信令节点的审核和心跳状态。成功入房的访客会断开信令，不能据此计算真实在线玩家人数。节点仅协助协商，未启用语音或游戏流量中继。

## 运行和故障边界

- `GET /v1/nodes` 通过 HTTP 或 HTTPS 返回官方节点及已批准且 90 秒内收到心跳的节点。目录允许跨源读取，响应要求不缓存，只列出公开地址、主机名和官方标记。HTTPS 通过证书验证来源，HTTP 目录可能被篡改。上线前应确认代理未缓存响应。
- `POST /v1/register` 接收纯文本 WS 或 WSS 地址，成功以 HTTP 201 返回 `id` 和一次性展示的 `token`。心跳接口 `POST /v1/heartbeat` 只接受 `Authorization: Bearer` 头中的节点凭据。两者禁止浏览器来源请求。每个 IPv4 或 IPv6 /64 每分钟最多 240 次目录查询、6 次申请、120 次心跳。最多保留 128 个待审、单入口最多 64 个已批准节点，双入口最多 63 个。官方入口不能与登记记录冲突。
- `nodes.json` 存放申请、审核结果与 256 位随机心跳凭据的 SHA-256 摘要，使用权限 0600 和原子替换。原始凭据仅保存在节点运营者的私有目录。备份也需限制访问，避免回滚时恢复已撤销的节点。不要手工编辑运行中的文件。中心重启后第三方节点须重新发心跳。节点超时或撤销后，旧房间号不能借助同地址重新上线继续使用。
- 号码和待处理的入房申请只在内存里，中心重启会失效。中心不可用时不能通过九位号码新加入。已有 P2P 会话不依赖中心，若房主信令节点仍可用可改用对应链接，也可使用 WV1 手动邀请。恢复后核对列表和新分配的号码。需要停用中心时，先停止服务并备份私有目录，再按普通节点模式启动。普通节点不提供目录和号码。

## 房间号资源和权限

九位房间号只用于临时组队，仍需房主核对校验码并批准。8 位[玩家 ID](ACCOUNTS.md#玩家-id)用于添加好友。Alpha6 的[小队邀请](ROOMS.md#小队邀请)由受邀人确认后直接入队。玩家 ID 和小队邀请均不经过 `/numbers`，也不影响节点审核。

`/numbers` 与 `/ws` 各有 512 条 WebSocket 的上限，合用每个来源每分钟 60 次未完成认证的升级限额，成功验票即归还名额。单个 IPv4 或 IPv6 /64 每分钟最多尝试 20 次号码操作。中心最多同时维护 256 个号码，每个号码同时等待 4 人、每分钟最多 12 次申请。每次申请限时 60 秒，超时、取消或拒绝后须重新申请。

号码使用随机九位数字，最长生存 6 小时，房主连接断开后失效。进程会将最近最多 65,536 个释放的号码保留 1 小时避免立即复用，重启后内存状态清空。号码关联当次节点的连续在线记录，重新登记相同地址无法继承旧申请。每次申请有独立编号和临时密钥，中心只转发公开握手信息与加密包。批准后访客可以复用收到的邀请，房主可通过撤销全部邀请换新。
