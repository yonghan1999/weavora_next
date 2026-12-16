# 织界 Lite 路线图

1.2.2 处于 Alpha 阶段。后续验收使用同版客户端和服务端，已完成的旧版互通测试仅作历史记录。当前进展见[交接记录](STATUS.md)，方案取舍见[决策记录](DECISIONS.md)。

## 下一步 · 公网部署与双机验收

- [ ] 在授权主机部署 `api.weavora.nullptr.work`。配置 DNS、证书与自动续期，按[宿主 Nginx 部署指南](../server/INSTALL.md)核对 HTTPS 目录的官方入口。外网验证 WSS 建房、九位号审批、HTTPS 邀请，确认原有站点和容器重启后仍可用。
- [ ] 两地 Windows 电脑用 IPv4 单栈和双栈轮流建房。检查浏览器冷启动、已启动时转交、自动换向和实际连接协议。
- [ ] 两端启用 Wintun，记录 10 次 UDP 探测的回包和丢包，进入同一局游戏，退出后检查网卡与路由清理。
- [ ] 实测声卡、耳麦和按键说话。比较键盘、鼠标和网吧背景声下的降噪效果与轻声可懂度。

按[双机验收步骤](verification-1.1.0.md)记录版本、网络类型、环境和结果。不要将本地 CA 联调或模拟 NAT 计为公网实测。

## 1.2.2 · 已在隔离环境完成

- [x] 玩家视角的大厅、入房与故障提示。覆盖最小窗口、麦克风状态、手动邀请和房间号切换、未加密风险、展开诊断与游戏联机测试。见[大厅](../tests/client.spec.ts)、[邀请](../tests/directory.spec.ts)、[网络设置](../tests/network-settings.spec.ts)与[游戏自测](../tests/game-probe.spec.ts)。
- [x] 官方中心的客户端、安装器和注册默认值统一为 `api.weavora.nullptr.work`。验证初始 HTTPS / WSS、用户手动选择 IP、重启保留与恢复默认。见[本地联调](../server/check/https.mjs)、[偏好测试](../tests/directory.spec.ts)和[部署测试](../server/check/test_install.py)。
- [x] 公网 IP、域名和 WS、WSS 四种组合。内嵌客户端可读取对应目录，WSS 拒绝自动降级。见[桌面回归](../scripts/test-embedded.mjs)和[目录测试](../tests/directory.spec.ts)。
- [x] 同一进程的两个官方入口共享目录与号码。WS 完整邀请、WSS 邀请页、号码核对和跨入口入房见[本地联调](../server/check/https.mjs)。只使用回环服务和临时 CA。
- [x] Docker 与宿主 Nginx 配合，原站首页保留，管理接口仅在 HTTPS 片段代理。见[真实代理和容器测试](../server/check/nginx_install.py)与[安装事务测试](../server/check/test_install.py)。

## 1.2.1 · 已在隔离环境完成

- [x] 一键部署可选 Docker Compose。用真实[容器联调](../server/check/docker_install.py)验证两种角色、回环代理、审核持久化、更新重建和卸载保留命名卷。IP 与域名的 Caddy 配置通过了离线校验。
- [x] 双架构服务打包与预演、包来源与摘要检查、两种安装角色、注册、更新失败恢复、回滚和保留数据卸载。见[打包与预演](../.github/workflows/windows.yml)、[下载校验](../server/check/test_bundle.py)和[安装事务测试](../server/check/test_install.py)。系统管理命令使用模拟。
- [x] 回环 HTTP 与 TLS 探测、IP 证书无 SNI 访问、本地 Caddy 轮换和重载失败处理。见[探测测试](../server/check/test_health.py)和[证书测试](../server/check/test_tls.py)。证书签发参数由真实 Certbot 解析，未向公网 CA 申请。

## 1.2.0 · 已在隔离环境完成

以下结果对应 `4926895`。之后的 Alpha 构建已移除旧设置迁移和跨版本邀请，当前要求见[交接记录](STATUS.md)。

- [x] 官方单节点和无 Docker 部署样例。全新客户端建房，IPv4 与双栈队友加入，旧用户的自建服务、关闭选项和本地模式保留。见[服务联调](../server/check/https.mjs)和[偏好测试](../tests/directory.spec.ts)。
- [x] 注册、审核、心跳、离线与撤销。未批准或失效节点不在公共目录。见[注册测试](../server/check/registry.mjs)和[号码测试](../server/check/numbers.mjs)。
- [x] 房主选定节点，成员本次跟随，保留个人设置。中心掉线不打断已建立的直连。见[多端联调](../server/check/https.mjs)。
- [x] 九位号审批、六位校验、密码与授权、撤销和限流。保留链接、二维码、完整 WSS 邀请和 WV1。见[审批加密测试](../tests/room-number-crypto.spec.ts)和[服务实现及单测](../server/src/numbers.rs)。
- [x] 多架构构建、协议兼容、双栈回退和资源复测。见[1.2.0 验收记录](verification-1.2.0.md)。

## 后续候选，未排期

- 独立评估可选中继与自建 STUN，明确流量成本、隐私和运营者控制。当前阶段不交付 TURN 或实际流量中继。
- 根据双机验收结果决定语音调优、游戏广播兼容、ICMP 和可选端口映射的优先级。保持默认不改路由器设置。
