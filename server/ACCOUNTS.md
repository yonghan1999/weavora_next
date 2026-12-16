# 织界 1.3.0 Alpha 交付候选 · 主站账号

主站由 Rust 服务带 `-registry` 启动。只有这个角色接受账号、[房间和好友](ROOMS.md)请求。普通信令节点没有这些路由，不建账号数据库，不需要 SMTP 或 TURN 密钥。访客仍可走原有临时邀请。

## 开通邮箱登录

1. 为主站准备可信的 HTTPS 和 WSS 地址，配置用户可访问的 DNS 与证书。按[部署说明](INSTALL.md)安装或升级中心。
2. 在邮件服务商处启用加密 SMTP，配置发件人及所需的域名验证。请使用独立授权码，按服务商要求完成 SPF、DKIM 和 DMARC。放通服务器到邮件服务商的出站连接。
3. 执行 `sudoedit /etc/weavora/credentials/accounts.env`。取消需要的行前的注释，填入真实值。每行一个值，逐字读取，勿加引号，不执行 shell 展开。未配置 SMTP 时停止发码，保留已有会话。证书联系邮箱与发信配置相互独立。

```ini
WEAVORA_SMTP_HOST=smtp.example.org
WEAVORA_SMTP_PORT=465
WEAVORA_SMTP_TLS=tls
WEAVORA_SMTP_USER=mailer@example.org
WEAVORA_SMTP_PASSWORD=请填写服务商发放的专用授权码
WEAVORA_SMTP_FROM=mailer@example.org
```

默认 `tls` 使用 465 端口建立加密连接。使用 587 端口时将模式切到 `starttls`，服务器必须支持升级加密。两种方式都验证证书，失败时不会改用明文。邮件包含中英文操作说明和验证码。可选的 `WEAVORA_TURN_URLS` 和 `WEAVORA_TURN_SECRET` 见 [TURN 说明](TURN.md)。桌面端来源固定为 `http://127.0.0.1:38261`。独立部署浏览器前端时通过 `WEAVORA_ACCOUNT_ORIGINS` 添加逗号分隔的完整 HTTPS 来源，例如 `https://play.example.org`，不带路径、通配符或结尾斜杠。

4. 在维护窗口运行 `sudo weavora reload-accounts`，然后 `sudo weavora status`。这会重启中心，清空在线会话的临时入房凭证，保留登录会话和永久房间。手工安装的 systemd 服务使用 `sudo systemctl restart weavora-center`。
5. 从外网检查 `/healthz` 返回 204。用受控邮箱在客户端发码、登录、退出并重新登录，确认玩家 ID、昵称、永久房间保持一致。测试另一台设备登录和撤销设备。校验服务日志中没有明文验证码、登录令牌或邮件内容。健康检查通过仍需实测邮件投递。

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
- 主站单进程持有私有的 `-registry` 目录。systemd 下默认为 `/var/lib/weavora`，托管 Docker 下为项目的 `_state` 数据卷。SQLite 文件 `accounts.sqlite3` 存储账号、会话摘要、房间归属、成员、长期申请和好友等关系。临时主持资格、当前联机入口、验证码、在线状态和短期消息仅存内存。房间音视频、文件与游戏数据不进入数据库。
- 升级前按[房间与备份说明](ROOMS.md)使用随包的 `rooms_backup.py` 离线备份。若还需保留原始副本，请在停服状态备份私有目录，包含 `nodes.json`、数据库及其日志文件。恢复旧备份会使撤销、转让和删除记录回到备份时间，恢复前评估影响，必要时清除恢复库的 `sessions` 表以要求重新登录。卸载保留凭据和数据。

## 协议

客户端只向登录时选定的可信主站直发 HTTPS 请求，不把令牌交给邀请中的信令节点。反向代理覆盖 `X-Forwarded-For` 为客户端单个 IP，覆盖 `X-Forwarded-Proto` 为实际协议。中心需设置可信回环代理。客户端使用 `POST /v1/account/<操作>`、`Content-Type: application/json`。除了登录发码和登录，均需 `Authorization: Bearer <token>`。请求体最大 32 KiB，时间戳均为 Unix 毫秒。

| 操作 | 请求 | 成功结果 |
| --- | --- | --- |
| `code` | `{email,purpose}` | `{ok:true}`。用途为 `login`、`change`、`new`、`delete` |
| `login` | `{email,code,name?,device?,remember?}` | `{user,token,expiresAt}`。首次验证成功时创建账号，后续登录不覆盖昵称 |
| `me` | `{}` | `{user}` |
| `profile` | `{name}` | `{user}` |
| `sessions` | `{}` | `{sessions:[{id,device,current,createdAt,expiresAt}]}` |
| `revoke` | `{id}` | `{ok:true}`。撤销本账号的指定会话 |
| `logout` | `{}` | `{ok:true}`。退出当前会话 |
| `email` | `{email,oldCode,newCode}` | `{user}`。同一会话验证原邮箱 `change` 与新邮箱 `new` 验证码，撤销其他会话 |
| `delete` | `{code}` | `{ok:true}`。以当前邮箱 `delete` 验证码注销，永久删除好友关系及名下房间。保留房间需先转让 |
| `turn` | `{roomId,epoch}` | `{iceServers,expiresAt}`。仅允许当前联机房间成员获取临时凭据，未配置时列表为空 |

`user` 为 `{id,name,email}`。ID 是随机的 32 位小写十六进制值，不随昵称或邮箱变化。邮箱使用 ASCII 裸地址并统一转成小写。昵称 1 至 20 个字符，设备名 1 至 48 个字符。每个账号保留最近 16 个登录会话。用户退出登录、撤销设备或旧会话被淘汰时，该登录会话的主持资格、入口和未使用的入房凭证立即失效，永久房间与成员关系保留。服务端只保存 256 位随机令牌的 SHA-256 摘要。

仅当 `remember` 明确为布尔值 `true` 时，会话有效期为 30 天。省略该字段或传 `false` 将创建临时会话，有效期最长 24 小时，连续 30 分钟没有成功的已登录请求也会失效。`expiresAt` 表示绝对到期时间。好友列表、收件箱和联机心跳等后台请求也计入活动。关闭程序时若退出请求未送达，服务器仍按上述时间限制处理。在共享电脑上请主动退出，必要时从另一设备撤销会话。

主站用内存记录临时会话的活动时间，同一会话最多每 2 分钟更新一次 SQLite 空闲期限。主站重启后按最后一次已写入的期限判断，临近超时时最多提前 2 分钟要求重新验证。各项时间限制都以服务器时钟为准。

验证码为六位数字字符串，5 分钟内有效，最多 5 次校验，成功后即失效。同一邮箱、同一用途成功发码后 60 秒才可重发。每 15 分钟每个邮箱最多 8 次发码尝试，每个 IPv4 或 IPv6 /64 最多 30 次且最多涉及 15 个不同邮箱，整个服务最多 300 次。同一出口的匿名请求每分钟最多 480 次，验证码校验类操作每分钟最多 30 次。已登录请求按账号每分钟最多 150 次，且同一出口合计每分钟最多 1800 次。超过限制返回 `busy`。

返回 `{error:错误码}`，例如 `invalid_request`、`invalid_email`、`invalid_name`、`invalid_code`、`email_taken`、`unauthorized`、`forbidden`、`tls_required`、`busy`、`mail_unavailable`、`turn_unavailable`、`internal`。

## 本机测试

在仓库根目录运行 `python3 -B server/check/accounts.py /路径/weavora-signald`。测试使用隔离的临时目录和回环地址，覆盖账号、重启持久化、12 人并发发码、SMTP 故障、来源检查和普通节点隔离。运行 `cargo test --locked --manifest-path server/Cargo.toml` 还会用 Python 与 OpenSSL 创建临时本机 CA，验证 TLS 和 STARTTLS 邮件投递、错误证书拒绝、验证码重发失败恢复和设备会话期限。

开发时可显式设置 `WEAVORA_ACCOUNT_TEST=1`，指定仅用于测试的全新私有目录及公开格式的测试地址，省略 `-trusted-proxy`，不配置 SMTP 或 `WEAVORA_ACCOUNT_FILE`。不要将该进程接入任何代理。只允许本地回环请求和回环 Host，拒绝转发头。此时启用独立数据库 `accounts-test.sqlite3`，随机验证码写入该目录的 `test-mail.jsonl`（0600），每行为 `{email,purpose,code}`。无固定验证码。只使用虚构邮箱，结束后清理测试目录。
