# 织界 0.6.0 Alpha6 · 主站账号

主站由 Rust 服务带 `-registry` 启动。只有这个角色接受账号、[房间和好友](ROOMS.md)请求。普通信令节点没有这些路由，不建账号数据库，不需要 SMTP 或 TURN 密钥。临时组队也必须先完成邮箱登录。临时组队通过中心的 `/ws` 获取[备用中转](TURN.md)凭据，需另开 `WEAVORA_GUEST_TURN=1`。

**升级到 Alpha6** 时请同步更新客户端和主站，按[升级和回退](INSTALL.md#升级和回退)保留原库。已有密码的用户照常登录。仅用过邮箱验证码的老用户，在原主站点「忘记密码？」设置首个密码。Alpha5 之前的申请式小队邀请已失效，需重新生成。

## 在线连接授权

每条新连接先带登录凭据向登录主站 POST `/v1/account/ticket`，请求字段 `service` 为 `room` 或 `numbers`。IP 测试使用 `/v1/ip-test/account/ticket`。返回的 `ticket` 是 64 位十六进制文本，20 秒内有效，每个会话最多挂起 32 张。以首条文本消息发送至同一主站的 `/ws` 或 `/numbers`，成功消费一次即失效。重连重新申请，禁止放在 URL 或日志中。退出、重置和撤销会清理对应未用票，连接心跳复查会话，发放备用线路凭据和审批时再次检查。测试和日常账号分别使用独立的房间、号码和票据。已建立的设备间连接不会因代理离线立即中断。

## 开通邮箱登录

1. 为主站准备可信的 HTTPS 和 WSS 地址，证书须匹配域名或 IP。按[部署说明](INSTALL.md)安装或升级中心。临时使用已有 HTTP 端口时，按[IP 测试步骤](INSTALL.md#临时开启-ip-测试模式)配置入口，并完成下面的 SMTP 设置。
2. 在邮件服务商处启用加密 SMTP，配置发件人及所需的域名验证。请使用独立授权码，按服务商要求完成 SPF、DKIM 和 DMARC。放通服务器到邮件服务商的出站连接。
3. 在 Linux **宿主机**执行 `sudoedit /etc/weavora/credentials/accounts.env`，Docker 安装也使用这个文件。早期版本尚未生成此文件时，先[用新版安装包升级中心](INSTALL.md#启用中心账号与升级)。取消需要的行前的注释，填入真实值。每行一个值，逐字读取，勿加引号，不执行 shell 展开。未配置 SMTP 时停止发码，无法注册、重设密码、更换邮箱或注销账号。两套主站上已设置密码的玩家仍可登录。证书联系邮箱与发信配置相互独立。

   在第三方服务商的「客户端设置」或「SMTP 发信」里查找发信服务器和凭据。下面的配置使用常见的 SSL/TLS 端口。把示例值替换为服务商分配的值。`HOST` 只填服务器名，`USER` 填 SMTP 用户名（有时与邮箱不同），`PASSWORD` 填专用 SMTP 密码或应用授权码，`FROM` 填服务商已验证的发件地址。仅支持 OAuth 登录或网页 API 的服务需要另外开通支持账号和授权码的 SMTP 服务。

```ini
WEAVORA_SMTP_HOST=smtp.example.org
WEAVORA_SMTP_PORT=465
WEAVORA_SMTP_TLS=tls
WEAVORA_SMTP_USER=mailer@example.org
WEAVORA_SMTP_PASSWORD=请填写服务商发放的专用授权码
WEAVORA_SMTP_FROM=mailer@example.org
```

服务商指定 587 和 STARTTLS 时，**替换**上面的两行，避免重复配置。

```ini
WEAVORA_SMTP_PORT=587
WEAVORA_SMTP_TLS=starttls
```

按服务商说明选择端口和加密方式。默认 `tls` 使用 465 端口建立加密连接。`starttls` 要求服务器支持升级加密。两种方式都验证证书，失败时不会改用明文。只需允许主站**向外**连接服务商，不需要给主站开放 465 或 587 入站端口。邮件包含中英文操作说明和验证码。可选的 `WEAVORA_TURN_URLS` 和 `WEAVORA_TURN_SECRET` 见 [TURN 说明](TURN.md)。桌面端来源固定为 `http://127.0.0.1:38261`。独立部署浏览器前端时通过 `WEAVORA_ACCOUNT_ORIGINS` 添加逗号分隔的完整 HTTPS 来源，例如 `https://play.example.org`，不带路径、通配符或结尾斜杠。

4. 在维护窗口运行 `sudo weavora reload-accounts`，然后 `sudo weavora status`。这会重启中心，清空临时入房凭证，保留两套账号库中的未过期登录会话和永久房间。手工安装的 systemd 服务使用 `sudo systemctl restart weavora-center`。
5. 从外网检查 `/healthz` 返回 204。用受控邮箱注册并退出，再用邮箱和密码登录，确认无需收码，玩家 ID、昵称和永久房间保持一致。测试另一台设备登录、撤销设备和重设密码后其他设备下线。校验服务日志中没有密码、验证码、登录令牌或邮件内容。健康检查通过仍需实测邮件投递。

### 使用 Resend 发送验证码

按 [Resend SMTP 文档](https://resend.com/docs/send-with-smtp)，在 [Domains](https://resend.com/domains) 验证发件域名，在 [API Keys](https://resend.com/api-keys) 创建仅允许发信的密钥。可将权限限定在对应域名。以下配置替代上面的示例，请保留文件中已有的其他设置。

```ini
WEAVORA_SMTP_HOST=smtp.resend.com
WEAVORA_SMTP_PORT=465
WEAVORA_SMTP_TLS=tls
WEAVORA_SMTP_USER=resend
WEAVORA_SMTP_PASSWORD=re_REPLACE_WITH_YOUR_RESEND_API_KEY
WEAVORA_SMTP_FROM=noreply@example.org
```

用户名固定为 `resend`。把 `PASSWORD` 的整个值换成完整 API Key，`FROM` 换成已验证域名下的发件地址。若验证的是子域名，发件地址也要用该子域名。使用 [Resend 默认测试地址](https://resend.com/docs/knowledge-base/403-error-resend-dev-domain) `onboarding@resend.dev` 时只能向自己的 Resend 账号邮箱发信。让队友收码前，先验证自己的发件域名。联机地址可以临时使用 IP，发件域名验证仍然需要完成。

保存后执行 `sudo weavora reload-accounts`。用测试邮箱在「注册账号」里点「获取验证码」，在 Resend 的邮件记录和收件箱里核对结果。

### SMTP 排障与重试

发码成功表示 SMTP 服务商已接收邮件。若收件箱没有邮件，请查看垃圾邮件、服务商退信及投递记录。检查 DNS、发件人授权和接收域的策略。主站拒绝未加密的 SMTP 以及不受信任的证书。

主站同时处理 4 封 SMTP 邮件，另有 24 个等待位置，等待最长 4 秒。单次 SMTP 投递最长 12 秒。客户端遇到 `mail_unavailable` 时，管理员可运行 `sudo weavora logs`，查看 `SMTP delivery failed` 后的类别。故障日志不含邮箱、授权码、验证码或服务商回显。

| 类别 | 建议检查 |
| --- | --- |
| `timeout`、`connection` | 主机名解析、出站网络、端口与加密模式是否匹配 |
| `tls` | 服务商证书的主机名、完整证书链、有效期及服务器时钟 |
| `authentication` | SMTP 是否开启、用户名、专用授权码及服务商的访问限制 |
| `temporary`、`rejected` | 服务商发送频率、发件人授权、退信或收件地址错误 |

临时故障无需重启系统，下一次发码会重新连接。发码失败后保留上一条未过期且尚未使用的验证码，距离最近一次尝试满 15 秒可重试。成功重发会替换旧码。若修改了 SMTP 配置文件，请在维护窗口执行 `sudo weavora reload-accounts`，然后重新发码。配置不完整导致主站启动失败时，恢复已验证的凭据文件或暂时注释全部 SMTP 行，再重载并确认服务状态。

### 密钥与存储

- 安装器将 `/etc/weavora/credentials/` 设为 root 私有目录（0700）。systemd 使用 `LoadCredential` 读取 0600 文件。Docker 将该目录下的单个 0640 文件只读挂载给容器组 65532，宿主机上仅 root 能进入父目录。使用宿主机 UID 映射时请核对容器组映射。不要将密码写进 Compose 文件、环境展示、命令行或 Git 仓库。
- 手工启动可令 `WEAVORA_ACCOUNT_FILE` 指向进程可读的私有配置文件，也可逐项传入同名环境变量。文件值优先。配置文件最多 16 KiB，不能含未知或重复字段。配置和备份均须限制读取权限。
- 主站单进程持有私有的 `-registry` 目录。systemd 下默认为 `/var/lib/weavora`，托管 Docker 下为项目的 `_state` 数据卷。SQLite 文件 `accounts.sqlite3` 存储账号、玩家 ID、密码哈希、会话摘要、小队归属、成员、历史待审申请和好友关系。临时主持资格、当前联机入口、验证码、在线状态、短期消息及[大厅和私信附件](ROOMS.md#大厅和私信附件)仅存内存。通话内的音视频、文件与游戏数据不进入账号数据库。
- 升级前停服备份完整私有目录，包括 `nodes.json`、账号库、独立的 IP 测试库及 SQLite 日志。[离线备份工具](ROOMS.md#主站备份和恢复)只处理常规账号库，会从副本中剔除会话、邀请、未兑换的主题码和历史待审记录。恢复旧备份可能会使旧密码重新生效，或撤销备份后的转让和删除操作。恢复前请核查这些变更。若使用原始副本恢复，必要时清空恢复库的 `sessions` 表以要求重新登录。卸载保留凭据和数据。

## 玩家 ID

账号响应中的 `user` 含 `{id,playerId,name,email}`。玩家在「好友」顶部复制自己的 ID，朋友在同一主站粘贴后[查找并发送好友请求](ROOMS.md#好友)。

- `playerId` 为 8 位数字字符串，首位非零。每个账号库独立分配，改名、重设密码和重启均不改变。注销后只保留已占用的号码，避免旧号码指向其他玩家。
- `id` 仍为 32 位小写十六进制账号标识，用于内部关联与权限校验。玩家 ID 仅用于展示和精确查找，不能代替登录令牌、邀请或入房凭证。
- 主站打开账号库时，在事务中创建 `player_ids` 表，分批为尚未分配的账号补号。新注册时与账号一起写入，号码冲突会重试。原账号标识、密码哈希、成员关系和好友关系均保留。

## IP 测试账号

[IP 测试模式](INSTALL.md#临时开启-ip-测试模式)默认关闭。两套环境使用相同的注册、密码登录、重设密码和设备管理流程。**仅用专用测试邮箱、独立密码和标有 `[IP TEST]` 的验证码。** 明文连接无法确认服务器身份，可能被监听或改写。邮件投递仍要求加密 SMTP。

- `WEAVORA_IP_TEST_CENTER` 只接受一个与中心主入口或官方副入口完全一致的公网 IP 地址，格式为 `ws://IP[:端口]/ws`，默认 80 端口省略。域名、内网地址和其他节点不适用。停用时请注释整行，空值或非法配置会阻止主站启动。
- 测试账号、房间、主题兑换码和好友单独存放在 `accounts-ip-test.sqlite3`。两套会话、票据和验证码互不通用。勾选保持登录后，最长 30 天，重启主站不会清空有效会话。未勾选时最长 24 小时，连续 30 分钟无活动失效，正常退出应用会撤销临时会话。
- 只有专用的 `/v1/ip-test/account/`、`/v1/ip-test/rooms/`、`/v1/ip-test/social/` 接口接收测试请求。反向代理须提供含实际端口的 `Host`，覆盖 `X-Forwarded-Proto` 为真实的 `http`，覆盖 `X-Forwarded-For` 为单个客户端 IP。仅信任指定的本机代理。不要转发明文请求到常规账号接口。
- 注册和找回密码分别向 `/v1/ip-test/account/code` 请求 `register` 和 `reset`。使用相同前缀下的 `account/register`、`account/login`、`account/reset` 对应常规接口。旧版只用验证码的测试账号须先点「忘记密码？」用原邮箱设置密码。
- 明文测试接口拒收 `password`。客户端验证密码长度后，用 PBKDF2-HMAC-SHA256 对 UTF-8 密码做 600,000 次迭代，盐为 `weavora/isolated-test/v1/` 加选中的完整 WS 地址，发送 32 字节结果的小写十六进制 `testCredential`。该值可被重放，必须当作密码保护。更改测试 IP 或端口后需重设测试密码。常规接口拒收此字段。两边均用随机盐和 Argon2id 保存口令摘要，不能拿测试凭据登录正式库。
- 收到 `ip_test_disabled` 时检查主站是否已加载开关。收到 `tls_required` 时核对端口、代理头和请求路径。收到 `mail_unavailable` 时按[SMTP 排障](#smtp-排障与重试)检查发信配置。

## 开发模式自检

登录前打开设置或登录后打开通用设置，在 3 秒内连点版本号 5 次，选择「进入开发模式」，再手动运行「检测主站」。确认前不会显示地址。关闭设置后工具自动隐藏。客户端并行核对当前主站目录、账号、注册与发信配置、房间和好友。对选中站点的 `account/status` 仅发送空 JSON 对象且不带会话。受同样的来源、入口和限流检查保护。响应只报告密码登录能力、记住登录的天数和是否加载了 SMTP 配置，不连接邮箱服务。账号、房间和好友的只读查询以无登录返回 401 为正常。仅玩家点击后才复制受限字段的结果，实际发信仍需测试邮箱收件验证。

## 协议

日常登录只向选定的可信主站直发 HTTPS 请求，不把令牌交给邀请中的信令节点。反向代理覆盖 `X-Forwarded-For` 为客户端单个 IP，覆盖 `X-Forwarded-Proto` 为实际协议。中心需设置可信回环代理。客户端使用 `POST /v1/account/<操作>`、`Content-Type: application/json`。除状态检查、注册、重设密码、这两项的发码和密码登录外，均需 `Authorization: Bearer <token>`。请求体最大 32 KiB，时间戳均为 Unix 毫秒。

| 操作 | 请求 | 成功结果 |
| --- | --- | --- |
| `status` | `{}` | `{login:"password",rememberDays:30,mailConfigured}`。不携带令牌，只检查配置，不发邮件 |
| `login` | `{email,password,device?,remember?}` | `{user,token,expiresAt}`。仅校验已有账号的密码 |
| `code` | `{email,purpose}` | `{ok:true}`。用途为 `register`、`reset`、`change`、`new`、`delete` |
| `register` | `{email,password,code,name?,device?,remember?}` | `{user,token,expiresAt}`。用 `register` 验证码创建账号并登录 |
| `reset` | `{email,password,code,device?,remember?}` | `{user,token,expiresAt}`。用 `reset` 验证码为已有账号设置密码，撤销全部旧会话并登录 |
| `me` | `{}` | `{user}` |
| `profile` | `{name}` | `{user}` |
| `sessions` | `{}` | `{sessions:[{id,device,current,createdAt,expiresAt}]}` |
| `revoke` | `{id}` | `{ok:true}`。撤销本账号的指定会话 |
| `logout` | `{}` | `{ok:true}`。退出当前会话 |
| `email` | `{email,oldCode,newCode}` | `{user}`。服务端保留接口。Alpha6 客户端隐藏更换邮箱入口。同一会话验证原邮箱 `change` 与新邮箱 `new` 验证码，撤销其他会话 |
| `delete` | `{code}` | `{ok:true}`。以当前邮箱 `delete` 验证码注销，永久删除好友关系及名下房间。保留房间需先转让 |
| `turn` | `{roomId,epoch}` | `{iceServers,expiresAt}`。仅允许当前联机房间成员获取临时凭据，未配置时列表为空 |

密码长度为 8 至 128 个 Unicode 标量值，保留首尾空格，不能全为空白。主站使用 Argon2id（19 MiB、2 次迭代、1 条并行通道），每次设置密码生成独立的 16 字节随机盐。登录时邮箱不存在、尚未设置密码或密码不符均返回 `invalid_credentials`。只有验证码通过后，注册才会提示 `email_taken`，重设密码才会提示 `not_found`。

邮箱使用 ASCII 裸地址并统一转成小写。昵称 1 至 20 个字符，设备名 1 至 48 个字符。每个账号保留最近 16 个登录会话。用户退出登录、撤销设备或旧会话被淘汰时，该登录会话的主持资格、入口和未使用的入房凭证立即失效，永久房间与成员关系保留。服务端只保存 256 位随机令牌的 SHA-256 摘要。

仅当 `remember` 明确为布尔值 `true` 时，会话有效期为 30 天。省略该字段或传 `false` 将创建临时会话，有效期最长 24 小时，连续 30 分钟没有成功的已登录请求也会失效。`expiresAt` 表示绝对到期时间。好友列表、收件箱和联机心跳等后台请求也计入活动。关闭程序时若退出请求未送达，服务器仍按上述时间限制处理。在共享电脑上请主动退出，必要时从另一设备撤销会话。

主站用内存记录临时会话的活动时间，同一会话最多每 2 分钟更新一次 SQLite 空闲期限。主站重启后按最后一次已写入的期限判断，临近超时时最多提前 2 分钟要求重新验证。各项时间限制都以服务器时钟为准。

验证码为六位数字字符串，5 分钟内有效，最多 5 次校验，成功后即失效。同一邮箱、同一用途成功发码后 60 秒才可重发。每 15 分钟每个邮箱最多 8 次发码尝试，每个 IPv4 或 IPv6 /64 最多 30 次且最多涉及 15 个不同邮箱，整个服务最多 300 次。同一出口的匿名请求每分钟最多 480 次，凭据校验类操作每分钟最多 30 次。同一邮箱每分钟最多连续尝试 8 次密码登录，成功登录、注册或重设密码后清零。已登录请求按账号每分钟最多 150 次，且同一出口合计每分钟最多 1800 次。超过限制返回 `busy`。

返回 `{error:错误码}`，例如 `invalid_request`、`invalid_email`、`invalid_name`、`invalid_password`、`invalid_credentials`、`invalid_code`、`email_taken`、`unauthorized`、`forbidden`、`tls_required`、`busy`、`mail_unavailable`、`turn_unavailable`、`internal`。

## 本机测试

在仓库根目录运行 `python3 -B server/check/accounts.py /路径/weavora-signald`。测试使用隔离的临时目录和回环地址，覆盖旧库补号、好友查找、邀请直接入队、重启持久化、12 人并发发码、SMTP 故障、来源检查和普通节点隔离。运行 `cargo test --locked --manifest-path server/Cargo.toml` 还会用 Python 与 OpenSSL 创建临时本机 CA，验证 TLS 和 STARTTLS 邮件投递、错误证书拒绝、验证码重发失败恢复和设备会话期限。

开发时可显式设置 `WEAVORA_ACCOUNT_TEST=1`，指定仅用于测试的全新私有目录及公开格式的测试地址，省略 `-trusted-proxy`，不配置 SMTP 或 `WEAVORA_ACCOUNT_FILE`。不要将该进程接入任何代理。只允许本地回环请求和回环 Host，拒绝转发头。此时启用独立数据库 `accounts-test.sqlite3`，随机验证码写入该目录的 `test-mail.jsonl`（0600），每行为 `{email,purpose,code}`。无固定验证码。只使用虚构邮箱，结束后清理测试目录。
