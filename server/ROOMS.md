# 主站房间和好友接口

1.3.0 交付候选（Alpha，尚未正式发布）。客户端默认通过主站 HTTPS 发送 POST，使用 JSON 请求体和 `Authorization: Bearer <token>`。普通信令节点不提供这些接口。账号、房间、成员、好友关系和邀请摘要只在主站持久化。主站不接收房间聊天、语音、游戏、文件或画面内容。时间戳和过期时间均为 Unix 毫秒。

[IP 测试模式](INSTALL.md#临时开启-ip-测试模式)使用独立的 `/v1/ip-test/rooms/` 和 `/v1/ip-test/social/` 路径。测试房间的联机入口仅限主站指定的 WS 地址。把 `WVR.` 开头的房间邀请码粘贴到同版客户端，双方都要先确认同一 IP 和端口。邀请码的编码可还原。请勿在明文测试中发送敏感私信。

## 永久房间

路由前缀 `/v1/rooms/`。读操作也用 POST。用户和房间 ID 为 32 位小写十六进制字符串。只有 `owner` 和 `admin` 可管理普通成员。当前在线主持人可以是任一成员，主持资格不授予管理权限。

| 操作 | 请求 | 成功响应和权限 |
|---|---|---|
| `create` | `{name,max?}` | `{room}`。房名不超过 48 个 UTF-16 编码单元，人数 2 至 12，默认 12 |
| `update` | `{roomId,name,max}` | `{room}`。房主可改名和调整人数上限，不能低于当前成员数 |
| `list` | `{}` | `{rooms:[room],pending:[{id,name,requestedAt}]}`。前者为已加入房间，后者为本人尚待审批的申请，最新在前 |
| `withdraw` | `{roomId,requestedAt}` | 仅撤回本人在该时间发起的申请。如果已批准，返回 `{ok:true,status:"member"}` 并保留成员资格。已处理或较旧的请求不会删除新申请 |
| `get` | `{roomId}` | `{room,members,pending,banned}`。普通成员的后两项为空数组 |
| `invite` | `{roomId}` | `{invite,expiresAt}`。房主和管理员生成 24 小时有效的申请码。每位邀请人在该房间新建的码取代自己的旧码 |
| `revoke` | `{roomId}` | `{ok:true}`。房主或管理员撤销该房间的所有申请码 |
| `join` | `{invite}` | `{roomId,status:"pending"}`。已加入时为 `"member"`，重复申请不会新增记录。申请码不能用于直接联机 |
| `approve` / `reject` | `{roomId,userId}` | 房主或管理员批准加入或拒绝申请 |
| `role` | `{roomId,userId,role:"admin"或"member"}` | 仅房主任免管理员 |
| `transfer` | `{roomId,userId}` | 仅房主可将所有权转让给已有成员，原房主变普通成员 |
| `mute` | `{roomId,userId,muted:boolean}` | 房主或管理员禁言或解除禁言。仅限普通成员 |
| `remove` / `ban` / `unban` | `{roomId,userId}` | 房主或管理员移除、封禁或解封普通成员。解封后需要重新申请 |
| `leave` | `{roomId}` | 放弃永久成员资格，房主须先转让。单次离线请勿调用 |
| `dissolve` | `{roomId}` | 仅房主解散并删除房间、邀请和成员记录 |

未列响应的写操作成功返回 `{ok:true}`。房间摘要为 `{id,name,max,ownerId,role,memberCount,online,updatedAt,epoch,hostId,pendingCount?}`，其中 `role` 为调用者的权限。没有当前主持人时 `epoch` 和 `hostId` 为 `null`，仅房主和管理员可见 `pendingCount`。`online` 表示已发布本次联机的可用入口。成员为 `{id,name,role,muted}`，待审批和封禁列表元素为 `{id,name}`。列表和详情不返回任何连接凭据。

## 当前联机

以下操作沿用 `/v1/rooms/`。房间长期存在，每次上线有独立的数字 `epoch`。临时主持人使用随机 `lease` 维护本次联机，租约有效期 60 秒。主持人须在期限内发布邀请，未发布时单靠心跳不会延长租约。租约、短期联机入口、设备凭证只存在主站进程内存中。主站重启或租约到期，先前的入口和凭证全部失效。

| 操作 | 请求 | 成功响应 |
|---|---|---|
| `claim` | `{roomId,epoch?}` | 首人得到 `{hosting:true,hostId,epoch,lease,expiresAt}`。其他成员得到 `{hosting:false,hostId,epoch,invite,expiresAt}`。若 `invite` 为空字符串，稍后再查。重连时附带原 `epoch` 只查询匹配的联机，不会抢占主持权 |
| `publish` | `{roomId,lease,invite}` | `{epoch,expiresAt}`。主持人发布已批准或官方节点 `wss://host[:port]/ws#22位凭据`，本机测试可使用回环 WS |
| `renew` | `{roomId,lease,available?,connected?}` | `{epoch,expiresAt,members,devices,rotateInvite}`。主持人每 12 秒续约，同步成员和设备权限。信令中断时发送 `available:false` 将入口隐藏，曾发布且仍有队友连线时可用 `connected:true` 保持本次联机 |
| `get` | `{roomId,epoch,deviceKey}` | 已通过本次联机验证的队友可在普通详情外获得 `devices`。同一轮联机中，登录会话与设备不匹配会返回 `forbidden`。联机已切换时仅返回普通详情，供客户端判断是否接任或重新连接 |
| `release` | `{roomId,lease,successorId?,deviceKey?}` | 普通离开返回 `{ok:true}`，释放本次联机。指定已验证的接任账号和设备时返回 `{ok:true,epoch,expiresAt}`，为对方预留 15 秒 |
| `follow` | `{roomId,epoch,deviceKey}` | 传入交接前的 `epoch`。响应与 `claim` 同形，另有 `hostKey` 和 `members:[{userId,deviceKey,muted}]`。仅接任者首次领取时返回新租约 |
| `proof` | `{roomId,epoch,deviceKey}` | `{proof,expiresAt}`。成员按设备申请短期凭证，最多有效 120 秒且限当前联机 |
| `verify` | `{roomId,epoch,deviceKey,proof}` | `{userId,muted}`。仅当前主持人校验，成功即消耗凭证 |

`deviceKey` 来自客户端设备的 P-256 未压缩公钥，无填充的 URL-safe Base64 共 87 个字符。主持端应传入已验证签名的对端密钥，不信任加入者自行声明的密钥。每次加入重新领取凭证。主持人只在验证成功后接纳成员。

临时主持人正常离开时可在现有的已验证连接中选择下一位主持人。主站核对他的成员资格、设备公钥和原登录会话，撤销旧租约、联机入口及未使用凭证。曾通过上次联机认证的成员调用 `follow` 即可核对接任者公钥及其他有效的设备身份。返回的设备列表包含接任者，排除退出主持人的账号。客户端只保留设备、账号和有效成员身份都匹配的连接。接任者领取租约后应发布新的联机入口。接任前普通 `claim` 只返回空邀请。预留超时后任何有效成员都可重新发起联机。未通过认证或另行登录的设备不能使用其他设备的 `follow` 权限，须重新入房。该流程不更改房间所有权、管理权限或禁言状态。

主持人意外断网时，原租约届满前不允许抢占。入口在租约到期后立即失效，主站对曾经发布过入口的联机额外保留 20 秒已验证的设备身份。在这一窗口中，首个使用原登录会话、设备公钥和上轮 `epoch` 调用 `follow` 的有效参与者接任，其他参与者可核对新主持。如果有人已用普通 `claim` 开启新联机，则先前的设备身份全部失效。未发布过入口、主持人被移除、登录会话被撤销或过期、主站重启时，客户端走普通重连。

移除、封禁或退出永久房间时，主站立即撤销该账号的联机证明和管理邀请。若被移除者正主持，旧租约失效。其他情况下主持端在续约时收到 `rotateInvite:true`，须轮换临时邀请码再发布。主站无权直接关闭已经建立的端对端连接，客户端必须执行成员权限同步，失去租约后不可继续接待。

### 设备退出及权限生效时间

在「账号与安全」中退出另一台设备，只会让那台设备失去访问权限。同一账号的其他有效设备可以继续联机。禁言、移除和封禁针对账号，适用于该账号的所有设备。禁言会停用语音、共享音频和房间聊天，不影响游戏。

`devices` 是本轮联机仍有效的设备授权，元素为 `{userId,deviceKey,muted}`。初始主持人由租约和登录会话单独验证。主站核对会话是否已撤销、到期或因空闲失效，不向队友公开登录会话标识。大厅的房间列表和普通详情不包含设备公钥。

每台在线客户端约每 12 秒向主站核对一次权限，网络恢复时也会核对。接到撤销结果后，本机清除对应设备的直连和中转，并停止与该设备传输文件和共享画面。主持人还会通知队友更新名单。先前的响应不能用于移除刚重新验证的设备。主站暂时不可用时，已经连通的队友仍可联机。如果通信双方都收不到新的权限信息，管理操作要等至少一端恢复同步后才能生效。

## 好友

路由前缀 `/v1/social/`。用户摘要为 `{id,name}`，好友另含 `online:boolean` 和 `status`，其值为 `online`、`away`、`busy` 或 `offline`。昵称通过 `/v1/account/profile` 修改。仅已互为好友的用户可见对方在线状态。

| 操作 | 请求 | 成功响应 |
|---|---|---|
| `list` | `{status?}` | `{friends,incoming,outgoing,blocked}`，均为用户摘要数组。可每 20 秒刷新 |
| `ping` | `{status?}` | `{ok:true}`。刷新在线状态，超过 60 秒未更新则视为离线 |
| `search` | `{userId}` | `{user}`。只按完整用户 ID 精确查找，不返回邮箱 |
| `request` / `accept` / `reject` | `{userId}` | 发送、同意或拒绝好友请求 |
| `cancel` / `remove` | `{userId}` | 取消发出的请求或解除好友关系 |
| `block` / `unblock` | `{userId}` | 拉黑会同步删除双向好友和申请记录，解除不会自动恢复 |
| `send` | `{userId,text}` | `{ok:true}`。仅限发给在线好友，每条最多 500 个字符 |
| `inbox` | `{}` | `{messages:[{id,from,text,time}]}`。从内存收取待送达消息，读取即删除 |

`status` 可选 `online`、`away`、`busy` 或 `invisible`。隐身时向好友显示离线。临时私信进入主站内存，最多保留 120 秒，不提供历史记录或离线信箱。每人 10 秒内最多发送 20 条，单个收件箱最多 64 条，主站同时最多缓存 2048 条。客户端在本次登录期间为每位好友保留最近 100 条消息。解除好友关系或拉黑会清空两人之间的待送达消息。

未列出返回值的操作成功返回 `{ok:true}`。错误体为 `{error:string}`。常用错误包括 `invalid_request`、`unauthorized`、`forbidden`、`not_found`、`room_full`、`lease_expired`、`invalid_proof`、`offline`、`busy` 和 `internal`。

## 主站备份和恢复

只对运行 `-registry` 的主站操作。普通节点没有账号或永久房间数据库。以下命令适用于 Linux 主机和 Python 3.10 以上。工具与此版本的服务包一起分发，先在解压目录执行 `sha256sum -c SIGNAL-SHA256SUMS.txt`。使用受信任的服务包和私有目录，备份应加密后异机保存。

- 备份保留邮箱、密码哈希、昵称、房间、已批准成员、权限、禁言和封禁、好友与黑名单。如果存在 `nodes.json`，也会保留节点注册及审核状态。
- `rooms_backup.py` 只备份常规账号库 `accounts.sqlite3`，不会包含 `accounts-ip-test.sqlite3`。停服后直接备份整个数据卷则可能同时包含测试数据，请按个人信息保护。
- 备份副本自动移除登录会话、房间申请码和待审批的入房申请。恢复后所有人重新登录，房主或管理员生成新链接，尚未通过的成员重新申请。原主站数据不会因备份而改写。
- 临时主持资格、当前联机入口、设备凭证、在线状态和私信随进程结束清空。邮件和 TURN 密钥、Nginx 站点、证书、启动配置、客户端本地记录不包含在此备份中。另行保护这些配置和密钥。
- 数据库含个人信息。目录须为 0700，文件须为 0600。工具要求新路径，拒绝覆盖、符号链接、不安全权限和正在使用的注册目录。校验摘要只能发现损坏，不能证明来源可信。失败时保留原件，任何未完成的输出目录均不可用于恢复。

### 备份

选择维护窗口。停服前通知玩家，重启后需要重新建立线上入房入口。以下示例在 root 的 Bash 会话中运行。将工具路径改为实际解压位置，输出目录每次使用新名称。预留至少两份数据库大小的可用空间。

```bash
umask 077
tool=/root/weavora/rooms_backup.py
install -d -m 0700 /root/weavora-backups
backup=/root/weavora-backups/center-$(date -u +%Y%m%d-%H%M%S)
```

**安装器的 systemd 主站**使用 `weavora-signald.service`。手工使用示例单元时，改为 `weavora-center.service`。自定义安装以实际 `-registry` 路径为准。

```bash
(
  set -eu
  unit=weavora-signald.service
  systemctl is-active --quiet "$unit"
  systemctl stop "$unit"
  trap 'systemctl start "$unit"' EXIT
  python3 "$tool" backup /var/lib/weavora "$backup"
)
```

**安装器的 Docker 主站**在容器内使用 `/state`。以下示例适用于本机 Docker、默认本地数据卷和安装器生成的 Compose 项目。先核对 `weavora status` 及容器项目名称。使用远程 Docker 或第三方存储驱动时，需在实际数据主机上按其文件系统与权限规则操作。

```bash
(
  set -eu
  docker_cmd=(docker --host unix:///var/run/docker.sock)
  compose=("${docker_cmd[@]}" compose --env-file /dev/null -f /opt/weavora/compose.yaml)
  container=$("${compose[@]}" ps -q signal)
  test -n "$container"
  state=$("${docker_cmd[@]}" inspect --format '{{range .Mounts}}{{if eq .Destination "/state"}}{{.Source}}{{end}}{{end}}' "$container")
  test -n "$state" && test -f "$state/accounts.sqlite3" || exit 1
  "${compose[@]}" stop signal
  trap '"${compose[@]}" start signal' EXIT
  python3 "$tool" backup "$state" "$backup"
)
```

两个示例都会在退出子 Shell 时尝试启动原服务。完成后执行 `weavora status`，确认主站恢复，读取 `/healthz` 应返回 204。若备份失败，先查明错误再选择新目录重试。不要只复制正在运行的 SQLite 主文件，不要删除 SQLite 日志、数据卷或源目录。

### 恢复到新目录并验收

1. 在隔离环境确认备份来源、时间点和服务版本。使用与备份匹配的程序。执行下列命令生成独立副本，工具会校验摘要、SQLite 完整性和外键，不会切换线上目录。

   ```bash
   candidate=/root/weavora-backups/recovered-$(date -u +%Y%m%d-%H%M%S)
   python3 "$tool" restore "$backup" "$candidate"
   ```

2. 保持公网入口关闭。核对备份时间点以后发生的密码重设、邮箱变更、账号删除、房主转让、成员移除、封禁和节点撤销。旧快照可能使旧密码重新生效，重新赋予旧邮箱或撤销过的成员权限。恢复前先处理这些差异，必要时换用较新的可信备份。
3. 正式切换前停服并为当前状态再做一份独立备份。保留原数据目录或原卷作回退。把恢复副本中的 `accounts.sqlite3` 和可能存在的 `nodes.json` 放入**全新的空目录或空卷**。不要把文件混入原库及其旧日志。systemd 交给 `weavora:weavora` 并将 `-registry` 指向恢复后的私有目录。托管 Docker 使用新的命名卷挂载到 `/state`，容器内所有者为 `65532:65532`。核对权限和持久化挂载后再启动，防止服务误建空库。
4. 在受控网络验证旧登录已失效。用测试邮箱重新登录，核对玩家 ID、房间所有权、成员、禁言、好友和节点目录。加入已保存的房间，再邀请另一位测试玩家，确认旧链接失效、新申请可审核。验证通过后开放入口。若验收失败，停服，恢复原目录或原卷挂载，再启动并检查。一次只运行一个主站写入该目录。

### 回归演习

在源码根目录运行 `python3 -B server/check/rooms_recovery.py /路径/weavora-signald`。测试只使用回环地址、虚构邮箱和临时目录，覆盖同一验证码并发注册、多人同时审批和抢占主持、空位不足、12 人并发读写、停服备份和新目录恢复。它会输出本机混合请求的中位数、第 95 百分位延迟、CPU 时间和抽样常驻内存。结果只反映所用机器及构建，不包含公网或真实邮件时延。
