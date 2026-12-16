织界 Lite · 游戏联机 UDP 测试（Windows 10/11 x64）
Weavora Lite · Game link UDP test (Windows 10/11 x64)
English instructions follow below.

只和信任的队友测试。两人进入同一房间，都开启「游戏联机」，等各自的「游戏地址」出现。
无需启动游戏。直连、经队友中转或使用可用的服务器中转均可测试。

两种测法任选一种
  客户端内测　点队友头像，选「测试联机」。客户端使用 UDP 45320，队友无需运行本工具。
  独立工具　双方都运行 Weavora-UDP-Check.exe，按下方步骤测试 UDP 45319。

如何使用独立工具
  1. 双方解压并运行程序。它会自动找到 Weavora Lite 网卡，显示「我的游戏地址」。
  2. 在织界里点队友头像，找到对方的「游戏地址」。请勿填写自己的地址或公网地址。
  3. 双方在 60 秒内互填对方的游戏地址，按回车。也可只填最后一段数字。
     例如甲为 10.20.30.1，乙为 10.20.30.2，甲填 2，乙填 1。
  4. 第一次收到有效回复后再测 4 秒。两人对照测试结果，按回车退出。

如何看结果
  双向 UDP 测试通过　收到了有效回复，显示平均往返时间。进游戏时，填写开服队友的
    「游戏地址」。需要端口时，请用游戏里显示的端口。开服队友可以是房间里的任何人。
  只收到请求　能收到队友发来的请求，本机请求没有收到有效回复。请对照双方结果，
    检查两台电脑的防火墙应用权限，保留防火墙保护。
  未收到队友数据　确认两人还在同一房间，都开启「游戏联机」，且同时运行独立工具。
    重新核对双方地址。若仍无回复，可在客户端里用「测试联机」再测。
  找不到网卡或游戏地址　请先在 Windows 客户端里开启「游戏联机」并允许系统授权。
  端口不可用　每台电脑只运行一份工具。确认 UDP 45319 未被其他应用占用后重试。

本工具未签名，以普通用户权限运行即可。它不装驱动，不修改网络设置或防火墙。
测试只验证两人游戏地址之间的 UDP 45319 往返。其他端口、TCP 和游戏内房间发现需要另测。
织界不转发系统 ping 使用的 ICMP，ping 失败无法判断游戏联机是否可用。

默认跟随 Windows 显示语言。可在工具所在目录打开 PowerShell，手动选择本次语言。
  .\Weavora-UDP-Check.exe --lang zh-CN
  .\Weavora-UDP-Check.exe --lang en

-------------------------------------------------------------------------------

Play only with people you trust. Join the same room, turn on Game link on
both PCs and wait for your Game addresses. You can test without starting
a game. Direct connections, teammate relays and available server relays
all support this test.

Choose one test
  In Weavora, click the player's avatar and choose Test link. This uses
    UDP 45320. Neither player needs the standalone tool.
  To check UDP 45319, both players run Weavora-UDP-Check.exe as follows.

Using the standalone tool
  1. Extract and run the program on both PCs. It finds the Weavora Lite
     adapter and shows your game address.
  2. Click your teammate's avatar in Weavora and find their Game address.
     Avoid your own address and any public IP.
  3. Within 60 seconds, each player enters the other player's game address
     and presses Enter. The last number alone also works.
     If A has 10.20.30.1 and B has 10.20.30.2, A types 2 and B types 1.
  4. The test runs for 4 more seconds after the first valid reply.
     Compare results on both PCs. Press Enter to exit.

Understanding the results
  Two-way UDP test passed
    The tool shows the average round-trip time. To play, enter the Game
    address of the teammate running the game server. Any teammate can host
    the game. If the game asks for a port, use the one shown in the game.
  Requests arrived but no valid replies
    Your PC received your teammate's requests. Compare results and check
    app permissions on both PCs. Keep the firewall on.
  No data from your teammate
    Check the room, both game addresses and Game link on both PCs. Run the
    standalone tool together. You can also try Test link in Weavora.
  Missing adapter or Game address
    Turn on Game link in Weavora for Windows and approve the Windows prompt.
  Port unavailable
    Run only one copy per PC. Check whether another app uses UDP 45319.

This unsigned tool runs as a regular user. It installs no drivers and leaves
network and firewall settings unchanged. It checks only UDP 45319 between
the two game addresses. Other ports, TCP and in-game discovery need separate
tests. Weavora does not carry ICMP, so a failed ping cannot diagnose Game link.

The tool follows the Windows display language. To override it for one run,
open PowerShell in the tool's folder and choose a command below.
  .\Weavora-UDP-Check.exe --lang en
  .\Weavora-UDP-Check.exe --lang zh-CN
