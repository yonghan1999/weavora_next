# 织界 Lite · Weavora Lite

[中文组队指南](QuickStart.html#zh) · [Quick start in English](QuickStart.html#en) · [更新记录](CHANGELOG.md)

## 第一次打开

1. 使用 Windows 10 或 11 的 64 位版本，确保已安装 Microsoft Edge WebView2。便携版请先完整解压，保留所有文件，再打开 `WeavoraLite.exe`。安装版可从开始菜单启动。两版请勿同时运行。
2. 点击顶栏的地球切换语言，点击问号随时查看离线指南。请和队友使用同一版客户端、同一主站。用邮箱和密码登录可保留房间和好友。只玩一局可选「匿名登录」，确认或修改昵称后点「进入大厅」。
3. 在「创建房间」里创建并进入，点击「邀请队友」。保存的房间用链接或邀请码申请加入，房主或管理员在「管理房间」里审核。临时组队可以用九位房间号或完整邀请。请勿分享密码或邮箱验证码。
4. 戴上耳机试麦。语音和文字聊天使用普通权限即可。一起玩游戏时，双方点「开始连接」并允许 Windows 授权，在游戏内建房或加入。需要手填地址的游戏，可点开服队友头像复制「游戏地址」，端口由游戏提供。

**第一次登录**。点「注册账号」，用邮箱验证码完成注册并设置密码。以前用验证码登录的老玩家请点「忘记密码？」，验证原邮箱后设置密码。重设密码后其他设备会退出登录。以后直接用邮箱和密码登录即可。

**《冰封王座》1.27 自动搜房（实验功能）**。使用相同补丁，一人在游戏里建房，其他人打开局域网列表加入。先连接再启动游戏、切到后台、换人建房都无需点选队友。联机期间，织界在本机识别局域网搜房请求和默认 UDP 6112 端口所属的游戏。点「断开连接」或离房即可停止。

**收起窗口继续玩**。点主窗口的 × 或按 `Alt+F4`，默认收起到系统托盘。你仍保持登录，语音和游戏联机继续。**麦克风和屏幕共享不会自动关闭。** 单击时钟旁的织界图标或再次打开同一个 `WeavoraLite.exe` 即可回来。托盘不可用时，窗口会最小化到任务栏。

**结束运行**。右键托盘图标选「退出织界」，也可以点设置窗口左下角的「退出织界」。想让 × 直接退出，在「通用设置」里关闭「关闭主窗口时收起到托盘」。最小化按钮可以单独设置。

**受邀参加 IP 测试时**，先确认这是可信的测试主站。在登录页选择「使用其他主站 → 登录自己部署的主站」，填写公网 IP 和端口，核对后勾选「IP 测试模式」。已在网络设置里选择明文 IP 中心的玩家可直接勾选。连接未加密，只用测试邮箱和带 `[IP TEST]` 的验证码，切勿输入账号密码。请把完整邀请粘贴到织界，退出后不会保持登录。

**用手机热点时**，打开邀请，等待织界自动从两边尝试。不用换人建房或关闭 IPv6。点队友头像，在「连接详情」里看是否「已直连」。直连也会消耗手机流量。用支持中转的主站分享自动邀请或九位号，匿名组队也能在直连失败后自动走服务器。直连恢复后会自动切回。

**遇到问题时**，先确认两人的织界、游戏版本和模组一致。请用「测试联机」查看回复次数，系统 ping 测不了这条线路。部分回复时，双方先暂停下载再测。防火墙应保持开启，检查是否允许织界和游戏联网。

**只与信任的人联机**。同房队友可看到连接地址，必要时会自动分担部分转发流量。游戏联机会让队友访问本机防火墙允许的部分服务。共享系统声音时可能传出通知和通话声。文件接收后请确认来源，保存完成再离房。

**更新或卸载前**，在系统托盘中退出织界。安装版与便携版共用当前 Windows 用户的设置。卸载会保留个人资料，在公用电脑上请先清除本机聊天记录并退出账号。请从可信来源获取这个尚未签名的候选版本，核对下载校验值。更新记录里的部署和详细验收资料见同版本源码包。

## Getting started

1. Use 64-bit Windows 10 or 11 with Microsoft Edge WebView2. For the portable version, extract all files into one folder and open `WeavoraLite.exe`. For the installed version, use the Start menu. Run one copy at a time.
2. Use the globe to change language and the question mark to open the offline guide. Use the same app version and main server as your teammates. Sign in with your email and password to keep rooms and friends. For a quick game, choose **Continue as guest**, keep or edit your nickname, then select **Enter lobby**.
3. Select **Create room**, then **Invite players**. For a saved room, send the link or invite code to your friends. The room owner or an admin reviews requests under **Manage room**. Quick games also support a nine-digit room number or a full invite. Keep your password and email codes private.
4. Put on headphones and test your mic. Chat and voice work without administrator rights. To play together, each player selects **Connect** and approves the Windows prompt. Host or join from inside the game. If it requires an address, click the host’s avatar to copy their **Game address** and use the port shown in the game.

**First sign-in.** Choose **Create account** to verify your email with a code and set a password. If you used to sign in with codes, choose **Forgot password?** to set your first password using your original email. A reset signs out your other devices. Next time, use your email and password.

**Frozen Throne 1.27 automatic discovery (experimental).** Use identical game builds. One player hosts a LAN game, and others join from the in-game LAN list. You can start the game later or switch hosts without returning to Weavora. While connected, Weavora checks local LAN searches and the game using UDP port 6112 on your PC. Select **Disconnect** or leave the room to stop.

**Keep playing in the background.** By default, clicking × on the main window or pressing `Alt+F4` hides Weavora in the system tray. You stay signed in and connected to voice chat and Game link. **An active mic or screen share stays on.** Click the Weavora icon by the clock or open the same `WeavoraLite.exe` again to return. If the tray is unavailable, the window minimizes to the taskbar.

**Quit the app.** Right-click the tray icon and select **Quit Weavora Lite**, or click the same button at the bottom left of Settings. To make × quit the app, turn off **Hide to the system tray when closing the main window** under **General**. The Minimize button has its own setting.

**Invited to an IP test?** Verify the server address and port before enabling **IP test mode**. This connection is unencrypted. Use a test email and only codes marked `[IP TEST]`. Never enter your account password here.

**Using a mobile hotspot?** Open the invite and let Weavora try connecting from both sides. You can keep the same host and leave IPv6 on. Click your teammate’s avatar and look for **Direct** under **Connection details**. A direct connection still uses mobile data. On servers with guest relays enabled, quick games joined by online invite or room number can use a relay if direct attempts fail. Weavora switches back when the direct connection recovers.

**Having trouble?** Check that both players have matching versions of Weavora, the game and its mods. Use **Test link** to count replies. Windows ping cannot test this connection. If only some replies arrive, pause downloads on both PCs and try again. Keep the firewall on and check app permissions for Weavora and the game.

**Play with people you trust.** Teammates can see network addresses and may automatically share some bandwidth to help others connect. Game link can expose services allowed by your firewall. Sharing system audio can include notifications and calls. Check who sent a file and finish saving it before leaving the room.

**Before updating or uninstalling**, exit Weavora from the system tray. Both editions share the current Windows user’s settings. Uninstalling keeps your local profile. On a shared PC, clear saved chat and sign out first. This candidate is unsigned. Use a trusted source and verify the download checksum. The matching source archive includes deployment instructions and test results.
