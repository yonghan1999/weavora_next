# 和队友一起玩 · Game link

[English guide](#playing-together)

## 从进房到进游戏

双方准备好同一版本的织界 Windows 10/11 x64 客户端、相同的游戏版本和模组。游戏联机会让同房间已开启联机的队友访问你电脑上允许联网的服务。只和信任的人开启，保持防火墙开启。

1. **进入同一个织界房间。** 点房间名静音加入，再各自点「开启联机」（临时组队点「开始连接」），按 Windows 提示授权。只有自己开启时会显示「等待队友联机」。「已连接 1/2」表示两位队友中有一位已连上并开启联机。请看开服者名字旁的状态。能通话、已开启联机、游戏列表出现房间和成功加入，需要分别确认。
2. **在游戏里建房和加入。** 一人建房，其他人打开游戏的局域网列表。游戏开服者可以是任何队友，同一织界房间内换人建房无需重新连接。
3. **结束后点「关闭联机」。** 这样还能接着聊。临时组队用「断开连接」。退房也会自动停止联机。只退出游戏时，织界会保留连接，便于再开一局。

**游戏要求输入地址时**，点开服队友的头像，点击「游戏地址」旁的数字复制。在游戏的「直接连接」或「通过 IP 加入」中粘贴，按游戏要求输入端口。房间邀请只用于进入织界。

**找不到游戏房间？** 展开「找不到游戏房间？」查看步骤。进小队后要先点房间名。若显示「等待系统授权」，请看自己的 Windows 提示。看到「正在恢复」时先留在房间，等恢复后再试。切换 Wi-Fi 或启停加速器后也按这个顺序操作。持续无变化再重新进房。只收起织界时，通话、已开启的麦克风、屏幕共享和联机会继续，离开电脑前请按需关闭。

点**实际在游戏里建房的队友**的头像，选择「测试联机」。只测一位，对方自动回复。换人建房就改测新开服者。关闭成员信息会取消正在进行的测试。

| 看到什么 | 接下来怎么做 |
| --- | --- |
| 联机测试通过 | 这一次 10 次测试都有回复。请回到游戏里刷新列表并尝试加入。游戏使用自己的端口，继续按下方步骤排查。 |
| 连接不太稳定 | 只收到 1 到 9 次回复。双方先暂停下载或屏幕共享，等网络稳定后再测。 |
| 没收到队友的回复 | 双方确认联机仍开启，互相测一次。检查 Windows 是否允许织界联网，再关闭并重新开启联机，无需退出语音。 |
| 未完成测试或超时 | 本次没有有效结果。检查双方状态，点击「重新测试」。仍失败时重新开启联机。 |

### 冰封王座 1.27 自动搜房

这是 Windows 实验功能。双方使用相同补丁。只需在《魔兽争霸 III：冰封王座》1.27 的「局域网」里建房或打开列表加入。可以提前连接再启动游戏，织界窗口收起后也不需要打开成员信息。

联机期间，织界会在本机识别游戏发出的局域网查询，并核对默认 UDP 6112 端口是否属于支持的游戏。进程名、路径和进程号不发送给队友。检测到游戏活动后，织界只向同房间内已连接且已开启联机的队友发出补充查询。队友迟到、断开重连或换人建房都会自动更新。游戏退出后停止补充查询，断开联机后停止识别。

列表仍为空时，请开服玩家留在等待加入的画面，其他人退出局域网列表再打开。双方核对完整补丁号、地图和默认局域网设置。收到其他版本的搜索提示时，先核对本机游戏。若提示织界收到队友公告，仍要检查游戏列表、游戏联网权限，并实际点击加入。没有公告提示也无法确定对方是否已建房。

如果游戏先启动，试一次先开启织界联机，再重启游戏。保持防火墙开启，只检查织界和游戏的联网权限。多网卡环境下，游戏可能只从实体网卡收包。请记录下面各步的结果，方便定位卡在哪一步。

开发复测先在同一真实局域网建立对照，再异网、互换开服者、分别从游戏和织界先启动。记录补丁号、测试回复数、是否收到公告、列表出现、点击加入、开局和散房后消失。仅记录结果。协议参考 [TFT 1.27 查询示例](https://github.com/magynhard/wc3_protocol)和 [W3GS 游戏公告](https://pkg.go.dev/github.com/nielsAD/gowarcraft3/protocol/w3gs#GameInfo)。[双端自动化测试](../tests/game/war3.spec.ts)用模拟网卡及合成公告，尚无双机实测结论。

### 两种填法

假设开服玩家显示的游戏地址为 `10.20.30.2`。下表中的数字仅为示例，请使用自己这局的值。

| 游戏 | 开服玩家 | 加入的玩家 |
| --- | --- | --- |
| Minecraft Java 版 | 打开世界，选择「对局域网开放」，记下本次端口，例如 `54321` | 多人游戏 → 直接连接，输入 `10.20.30.2:54321` |
| Terraria | 在多人游戏中建立主机，告知端口，默认 `7777` | 通过 IP 加入，地址填 `10.20.30.2`，端口填 `7777` 或主机指定值 |

### 连不上时按现象排查

| 现象 | 先检查什么 |
| --- | --- |
| 看不到「测试联机」 | 双方是否在同一房间、都已开启联机，并且都能看到自己的游戏地址？ |
| 提示地址冲突 | 请房主重建联机会话以更换网段，或请网络管理员检查 VPN 是否与游戏地址重叠。 |
| 没收到回复或丢包较多 | 双方各测一次。确认版本一致、防火墙允许织界使用虚拟网络、UDP 45320 没有被其他程序占用。关闭联机再开启后重测。 |
| 测试通过，找不到服务器 | 退出游戏的局域网列表再打开。仅在游戏支持手填地址时尝试开服队友的游戏地址。 |
| 能找到服务器，但进不去 | 重新核对游戏端口、版本、模组和密码，确认 Windows 防火墙允许对应游戏联网。 |
| 系统 ping 没反应 | 织界只转发游戏用的 IPv4 TCP 和 UDP。请使用内置「测试联机」和实际游戏验证。 |

[驱动和网络范围说明](../internal/game/README.md)

## Playing together

Use matching versions of Weavora Lite for 64-bit Windows 10 or 11, the game and any mods. Game link can expose services allowed by your firewall to other players who have enabled it. Only enable it with people you trust and keep the firewall on.

1. **Join the same Weavora room.** Select the room name to join with your mic muted. Each player selects **Start LAN** (**Connect** in a quick game) and approves the Windows prompt. **Connected 1/2** means one of two teammates is connected with Game link on. Check the player hosting the game by name. Voice, Game link, seeing a game and joining it are separate steps.
2. **Host or join in the game.** One player creates a LAN game and others join from the LAN list. Any player can host the next game without reconnecting to Weavora.
3. **Select Stop LAN to keep talking.** In a quick game, select **Disconnect**. Leaving the room also turns off Game link. Closing only the game keeps the link available for the next round.

**If the game requires an address**, click the game host’s avatar and copy their **Game address**. Paste it into the game’s direct connection field and supply the port if required.

**Can’t find the game?** Open the help section in the room. Check your Windows prompt if permission is pending. After switching networks or toggling an accelerator, wait for recovery before testing. Rejoin if recovery stalls. Hiding Weavora keeps your call, active mic, screen sharing and Game link running.

Select the actual game host’s avatar and choose **Test link**. Replies are automatic. Test one player at a time and test the new host if you switch. Closing the card cancels a running test.

| Result | Next step |
| --- | --- |
| All 10 replies | The test port worked for this sample. Refresh the in-game list and try joining. The game uses its own ports. |
| 1 to 9 replies | Pause downloads or screen sharing on both PCs. Test again after the connection settles. |
| No replies | Check both links are still on. Test in both directions, check firewall permissions for Weavora, then turn Game link off and on again. |
| Incomplete or timed out | No valid measurement. Check both players’ status and try again. Restart Game link if it happens again. |

### Finding a Frozen Throne 1.27 game

Use identical Windows game builds. After connecting, start the game whenever you like. Host or join in the in-game LAN list. Weavora can stay in the background.

Experimental discovery checks local search messages and the game using UDP port 6112. Process details stay on your PC. Weavora sends extra queries only to connected room members who have enabled Game link. Discovery follows players as they connect or leave. Disconnecting stops detection.

If the list stays empty, have the host wait in the lobby. Reopen the LAN list and check the exact patch, map and default LAN settings. A patch warning refers to the search on your own PC. A game announcement seen by Weavora still needs to reach the game. Check firewall permissions for the game and keep the firewall on. If the game started first, try restarting it with Game link on. Games that receive only on a physical adapter may still be unable to join.

### Address and port examples

These examples assume the game host’s address is `10.20.30.2`. Use the values shown for your session.

| Game | Hosting | Joining |
| --- | --- | --- |
| Minecraft Java Edition | Open your world, select **Open to LAN** and share the port shown, such as `54321`. | Choose **Multiplayer → Direct Connection** and enter `10.20.30.2:54321`. |
| Terraria | Choose **Multiplayer → Host & Play** and share the port, usually `7777`. | Choose **Join via IP**. Enter `10.20.30.2` for the address, then `7777` or the host’s actual port. |

### Troubleshooting

| Symptom | What to check |
| --- | --- |
| Test link is missing | Both players need to be connected in the same room, with Game link on and their own game address visible. |
| Address conflict | Ask the host to recreate the session for a different network range, or ask your network administrator about overlapping VPN routes. |
| No replies or frequent packet loss | Test from both sides. Check matching client versions, firewall permission for Weavora on the virtual network and whether another app uses UDP 45320. Turn Game link off and on, then test again. |
| Test passed but the server is missing | Reopen the in-game LAN list. Try the game host’s address only if the game offers direct connection. |
| Server found but the game won’t connect | Check the current game port, version, mods and password. Confirm that Windows Firewall allows the game. |
| System ping times out | Weavora forwards IPv4 TCP and UDP game traffic. Use Test link and join the game to verify connectivity. |
