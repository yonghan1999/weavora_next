# 和队友一起玩 · Game link

[English guide](#playing-together)

## 从进房到进游戏

双方准备好同一版本的织界 Windows 10/11 x64 客户端、相同的游戏版本和模组。游戏联机会让同房间已开启联机的队友访问你电脑上允许联网的服务。只和信任的人开启，保持防火墙开启。

1. **进入同一个织界房间。** 双方点击底部的「游戏联机」→「授权并开启联机」，同意 Windows 授权。看到自己的 `10.x.y.z` 游戏地址后就可以测试。
2. **先测联机。** 点开服队友的头像，在「成员信息」中点「测试联机」。对方无需操作。看到例如「10/10 次回复」，说明这轮 10 个测试包全部往返成功。「部分收到」表示有些回复没能按时回来，游戏可能卡顿。双方可以先暂停下载再测一次。换用队友或服务器中转、切回直连后，请按当前线路重测。测试与游戏使用不同端口，实际连入游戏还需要下一步。
3. **由一名队友在游戏里开服。** 任何队友都能负责开服。记下游戏显示的端口，发给同玩的队友。
4. **其他人直接加入。** 在织界点开服队友的头像，点击「游戏地址」旁的数字复制。在游戏的「直接连接」或「通过 IP 加入」中粘贴，按游戏要求输入端口。房间邀请只用于进入织界。
5. **结束后点击「关闭联机」。** 离开织界房间也会自动关闭。下次开服时重新复制当前地址和端口。

### 冰封王座 1.27 辅助搜房

这是 Windows 实验功能。双方使用相同补丁，在同一个织界房间开启「游戏联机」。谁在游戏里开房由玩家决定，可以和织界房主不同。

1. 一人在《魔兽争霸 III：冰封王座》1.27 的「局域网」里创建游戏，另一人打开局域网列表。
2. 列表里没有房间时，加入者切到织界，点击**开游戏的队友头像 → 辅助搜房**。保留成员窗口，切回游戏查看列表。找到房间后在游戏内加入。
3. 只向选中的队友查询，每 3 秒一次，最长 60 秒。「停止搜房」、关闭成员窗口、断开联机或离房都会停止。收到公告只说明织界收到了符合格式的消息，仍以游戏内可见并能开局为准。

未收到公告时先测双方的「测试联机」，再确认对方还在等待加入、游戏补丁一致、使用默认局域网发现端口、游戏允许通过 Windows 防火墙。不要关闭防火墙。游戏若只在实体网卡接收消息，仍可能无法发现。无需手填游戏地址。

开发复测先在同一真实局域网建立对照，再异网、互换开服者、分别从游戏和织界先启动。记录补丁号、测试回复数、是否收到公告、列表出现、点击加入、开局和散房后消失。仅记录结果。协议参考 [TFT 1.27 查询示例](https://github.com/magynhard/wc3_protocol)和 [W3GS 游戏公告](https://pkg.go.dev/github.com/nielsAD/gowarcraft3/protocol/w3gs#GameInfo)。[双端自动化测试](../tests/war3.spec.ts)用模拟网卡及合成公告，尚无双机实测结论。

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
| 没收到回复或丢包较多 | 双方各测一次。确认版本一致、防火墙允许织界使用虚拟网络、UDP 45320 没有被其他程序占用。关闭再开启「游戏联机」后重测。 |
| 测试通过，找不到服务器 | 游戏可能只向实体网卡广播。用开服玩家的游戏地址直接连接，并检查游戏是否监听虚拟网卡。 |
| 能找到服务器，但进不去 | 重新核对游戏端口、版本、模组和密码，确认 Windows 防火墙允许对应游戏联网。 |
| 系统 ping 没反应 | 织界只转发游戏用的 IPv4 TCP 和 UDP。请使用内置「测试联机」和实际游戏验证。 |

[驱动和网络范围说明](../internal/game/README.md)

## Playing together

Use matching versions of Weavora Lite for 64-bit Windows 10 or 11, the game and any mods. Game link can expose services allowed by your firewall to other players who have enabled it. Only enable it with people you trust and keep the firewall on.

1. **Join the same Weavora room.** Each player selects **Game link → Allow and connect** and approves the Windows prompt. Wait for your own `10.x.y.z` game address to appear.
2. **Test the connection.** Click the game host’s avatar and select **Player info → Test link**. The other player responds automatically. A result of 10/10 means all ten test packets made the round trip. A **Partial response** means some replies did not arrive in time. Both players can pause downloads and try again. Test again if the connection changes to another relay or returns to a direct link. The game uses its own port, so continue with the steps below.
3. **One player hosts the game.** Any player can host. Start the game server and tell your teammates which port the game shows.
4. **Other players join directly.** Click the game host’s avatar in Weavora. Click the number beside **Game address** to copy it. In the game, choose **Direct Connect** or **Join via IP**, paste that address and supply the port if required. Room invites are for joining Weavora.
5. **Select Disconnect when finished.** Leaving the room also turns off Game link. Check the current address and port before the next session.

### Finding a Frozen Throne 1.27 game

This experimental feature is for Windows. Use identical game builds, join the same Weavora room, and enable **Game link** on both PCs. Have one player host a LAN game. If the other player cannot see it in the LAN list, click the game host’s avatar in Weavora, choose **Find game**, and keep the panel open while checking the in-game list.

Only the selected teammate is queried, every three seconds for up to one minute. Close the panel or select **Stop looking** to cancel. An announcement means Weavora received a matching message. Check that you can see and join the game itself. If nothing arrives, test the link, verify the game version and default LAN discovery port, and check firewall permissions. Keep the firewall enabled.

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
| Test passed but the server is missing | Some games broadcast only on a physical network. Connect directly using the game host’s address and check that the game listens on the virtual adapter. |
| Server found but the game won’t connect | Check the current game port, version, mods and password. Confirm that Windows Firewall allows the game. |
| System ping times out | Weavora forwards IPv4 TCP and UDP game traffic. Use Test link and join the game to verify connectivity. |
