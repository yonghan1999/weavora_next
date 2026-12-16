# 织界 1.2.1 Alpha 信令服务一键部署

由主机管理员在专用 Linux 主机上执行。支持 AMD64 和 ARM64，安装器使用 Bash、Python 3.10 以上和系统 CA，无需 Node.js 或 Rust 编译环境。

- **直接安装**使用 apt 和 systemd，推荐 Debian 12 / 13 或 Ubuntu 22.04 / 24.04。
- **Docker 安装**使用本机 Docker Engine 和 Compose v2 插件。先确认 `sudo docker info`、`sudo docker compose version` 可用，且本机套接字为 `/var/run/docker.sock`。脚本不会安装或重启 Docker 引擎。

## 首次安装

1. 确认自己控制目标公网 IP。使用域名时，先让所有 A 和 AAAA 记录指向这台主机。校准系统时间，在云安全组及主机防火墙放通入站 TCP 80 和 443。80 用于签发和续期，443 用于 HTTPS 和 WSS。Rust 只监听 `127.0.0.1:8765`，请勿对外开放。
2. 将可信的 `Weavora-signald-Linux.zip` 解压到自己的空目录。进入该目录执行下列命令。保留同目录的压缩包和清单，脚本会自动选架构，无需手工解开 tar 包。

```sh
sha256sum -c SHA256SUMS.txt
bash install.sh install-center --dry-run
sudo bash install.sh
```

3. **Docker 安装先选 `9`，再选角色**。直接安装可直接选角色。**默认中心**选 `1`，在公网地址处回车使用 `101.42.1.164`。只有该服务器的管理员适合使用这个默认值。**自建信令节点**选 `2`，填写自己的公网 IP 或域名，不带协议、路径和端口。输入证书联系邮箱，核对信息和 [Let's Encrypt 服务条款](https://letsencrypt.org/repository/) 后确认。安装完成会打印 WSS 地址。
4. 运行 `sudo weavora status`。从另一网络验证 HTTPS 健康检查、WSS 建房和加入。中心还需检查目录与九位号审批。示例命令仅适用于已部署的默认中心。

```sh
curl -fsSi https://101.42.1.164/healthz
curl -fsS https://101.42.1.164/v1/nodes
```

健康接口应返回 HTTP 204，目录首项应为官方节点。中心本身也能独立提供信令。其他地址的中心不会自动改写客户端内置入口。信令只协助协商，不能保证任意网络间都能打洞。

## Docker 安装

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

安装后用 `sudo weavora` 重开菜单，或执行单条命令。下表的参数也可以传给 `sudo bash install.sh`。省略 `--yes` 时，变更前会请求确认。安装时使用 `--yes` 须同时提供 `--email`，并表示已同意证书服务条款。

| 菜单 | 命令 | 效果 |
| --- | --- | --- |
| 1 | `sudo bash install.sh install-center --email ops@example.org` | 安装中心、目录和房间号服务，可用 `--host` 改地址 |
| 2 | `sudo bash install.sh install-node --host node.example.org --email ops@example.org` | 安装独立节点，默认不提交申请 |
| 3 | `sudo weavora register` | 向默认中心登记公开地址，启用每 30 秒一次的心跳。再次执行复用本节点凭据 |
| 4 | `sudo weavora update` | 校验并切换信令程序和心跳脚本，可用 `--bundle /路径/Weavora-signald-Linux.zip` 指定包 |
| 5 | `sudo weavora rollback` | 回到上一次成功切换前的程序。上次切换意外中断时，恢复最后通过检查的程序 |
| 6 | `sudo weavora status` | 查看角色、地址、版本，检查服务、回环 HTTP 和带证书校验的 HTTPS。直接安装还检查续期计时器。中心同时检查目录 |
| 7 | `sudo weavora logs` | 查看最近 100 条服务日志 |
| 8 | `sudo weavora uninstall` | 停止并删除托管服务、管理命令和程序，保留原证书与数据 |
| 9 | `sudo bash install.sh install-center --docker` | 选择 Docker 部署，普通节点将 `install-center` 换成 `install-node` |

- 申请后只把申请 ID 和公开地址交给管理员。管理员核实控制权后，按[节点管理](REGISTRY.md)在中心本机审批。直接安装时管理命令使用完整路径，例如 `sudo -u weavora /opt/weavora/current/weavora-signald -registry /var/lib/weavora list`。心跳日志中 `pending` 表示待审，`online` 表示已上线。心跳会检查自己的公网 HTTPS 地址，主机也要能访问该地址。403 时应联系管理员核对登记状态。
- 切换前安排维护窗口。重启会断开信令，中心内存中的房间号失效，需要房主重新分享邀请。重启或健康检查失败会尝试恢复原程序。切换仅更新信令服务和心跳脚本，保留代理、管理工具、证书与审核数据。Alpha 期间客户端和服务端请使用同一构建。
- 计划停用公开节点时，请联系中心管理员撤销登记。直接安装卸载后保留系统依赖、服务账号、`/etc/weavora/acme`、安装记录、`/var/lib/weavora` 和 `/var/lib/weavora-proxy`。备份要保护私钥和注册凭据。按原角色和地址重装，普通节点需要再次选择注册来启用心跳。中断在首次安装期间时，可用原附件中的 `sudo bash install.sh uninstall` 清理后重试。

## 包来源和故障排查

- `--dry-run` 预览操作并校验指定的本地包，不安装、不联网或申请证书。正式安装时才检查端口、已有服务与账号，遇到冲突请先检查原有配置。脚本不会停用其他站点，也不会修改防火墙。已有手工或 Docker 部署请先备份，避免混用。
- `--bundle` 接受可信的 Linux 附件 ZIP、解压目录、带同目录清单的 tar.gz 或完整的单架构解压目录。单架构目录中有 `SIGNAL-SHA256SUMS.txt`。本地清单可检测文件损坏，请从可信渠道取得安装器和附件。
- 初装优先使用同目录的构建包。仅使用独立安装脚本或执行无参数的 `update` 时，从 GitHub 查询 main 最近成功且附件有效的推送构建。匿名下载通过 nightly.link 获取附件并比对 GitHub 提供的 SHA-256。也可用具有 Actions 只读权限的 `GH_TOKEN` 直接从 GitHub 下载。不会自动降级。访问受限或构建过期时请指定本地包。
- 直接安装即使指定了本地信令包，初装仍需联网访问发行版软件源、GitHub 的 Caddy 发行包、PyPI 和 Let's Encrypt。使用专用 Caddy 2.11.9 和 Certbot 5.4.0 虚拟环境。安装器校验 Caddy 归档摘要，按 IP 或域名申请证书。程序位于 `/opt/weavora`，服务分别由 `weavora` 与 `weavora-proxy` 账号运行。
- IP 短期证书有效期约六天。Docker 安装可用 `sudo weavora logs` 检查 Caddy 自动续期。以下步骤只适用于直接安装。

  `weavora-renew.timer` 每六小时检查一次，另有最多 30 分钟的随机延迟。换证前校验信任链、地址和代理配置，再重载 Caddy。安装后可运行 `sudo /usr/bin/python3 -I /opt/weavora/tls.py dry-run` **联网测试续期**。用 `systemctl list-timers weavora-renew.timer`、`sudo journalctl -u weavora-renew.service` 和实际在线证书检查结果。签发失败时先检查 80 端口、路由、DNS 与系统时间，避免反复请求触发 CA 限流。
