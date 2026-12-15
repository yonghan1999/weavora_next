# Windows 游戏联机

Windows 10/11 x64 的两名玩家进入同一房间后，各自点击「游戏联机」并接受系统授权。首次使用时，Windows 可能将 WireGuard LLC 签名的 Wintun 驱动装入系统驱动程序存储区。普通聊天和语音无需管理员权限。仅与可信成员开启游戏网络，房间内成员可能访问电脑上允许通过防火墙的高端口服务。

- Minecraft Java 版由房主选择「对局域网开放」，将系统显示的端口发给队友。队友使用「直接连接」，填写房主虚拟 IP 和该端口，例如 `10.20.30.1:54321`。
- Terraria 选择多人游戏并建立主机，队友通过虚拟 IP 和主机指定的端口加入，默认端口为 `7777`。
- Windows 防火墙询问时只允许需要联机的游戏。游戏若只在物理网卡广播或监听，请在游戏中选择虚拟网卡或绑定全部接口，优先使用直接连接。
- 本机物理网卡、VPN 与房间网段冲突时拒绝启动。运行中发生冲突会断开游戏网络。可重建房间更换随机网段。覆盖整个 `10.0.0.0/8` 的 VPN 与此版本不兼容。

## 不开游戏测试两台电脑

登录 GitHub，在 [Windows 构建记录](https://github.com/yonghan1999/weavora_next/actions/workflows/windows.yml) 中打开最新的成功构建，在页面底部的 Artifacts 下载 `Weavora-UDP-Check-Windows-x64`。双方解压后运行 `Weavora-UDP-Check.exe`，在 60 秒内各自输入对方游戏虚拟 IP 的末段数字。工具会显示是否收到有效回包和平均往返时间。它单独使用 UDP 45319，与实际游戏端口无关。详见 [使用说明](../../cmd/udpcheck/README.txt)。

## 数据范围与清理

房间对每个成员分配 `10.x.y.1` 到 `10.x.y.12`，前缀长度为 24。只传输发往已认证成员的 IPv4 TCP/UDP，以及虚拟网卡收到的 UDP 广播和游戏组播（包括 Minecraft Java 的 `224.0.2.60`）。不接管物理网卡的广播，不做网桥、端口转发或流量中继。

限制为 MTU 1500，无 IPv4 选项或 IP 分片。丢弃 ICMP、`224.0.0.0/24`、低于 1024 的端口，以及 1900、3389、5353、5355、5985、5986。请勿使用系统 ping 判断游戏连通性。Windows 防火墙继续生效。成员身份与源 IP 必须匹配，单播目的地址只能是本机虚拟 IP。

只有短期助手使用管理员权限。主进程通过仅限本机、单实例、校验进程身份的命名管道发送数据，并通过 WebRTC 加密数据通道连接房间成员。助手只配置新建适配器上的地址，保留系统默认路由、DNS、VPN 和防火墙设置。关闭游戏联机、离房或客户端退出时管道关闭，助手停止会话、删除临时 IP、销毁网卡并退出。驱动包可能留在系统驱动程序存储区，客户端不会卸载其他软件可能共用的驱动。

## 开发与实机检查

打包时运行 `go run ./internal/game/getdriver <应用目录>`，从 [Wintun 0.14.1](https://www.wintun.net/builds/wintun-0.14.1.zip) 提取 x64 DLL 与许可文件到可执行程序旁。也可在命令最后指定本地原版 ZIP。两份文件的 SHA-256 固定在 `driver/hash.go`。助手使用前还会检查 DLL 的 SHA-256 和 Windows Authenticode 签名。分发时请保留 `Wintun-LICENSE.txt`。

`go test ./internal/game/...` 检查地址冲突、包边界、身份绑定、广播与管道关闭。实机测试使用独立测试程序，需在 Windows x64 上显式执行以下 PowerShell 命令。它会请求 UAC 授权，若同意则使用真实驱动和 `10.100.22.0/24` 做一次本机 UDP 往返并检查路由清理。请先退出正在使用的游戏网络。

```powershell
go run ./internal/game/getdriver build/check
go test -c -o build/check/network-check.exe ./internal/game
$env:WEAVORA_TEST_WINTUN = '1'
try { .\build\check\network-check.exe -test.run '^TestWindowsAdapter$' -test.v }
finally { Remove-Item Env:WEAVORA_TEST_WINTUN }
```

实机回环只能验证适配器和授权流程。跨网络游戏还需要两台 Windows 电脑实测建房、语音、游戏直连、断线恢复和离房清理。
