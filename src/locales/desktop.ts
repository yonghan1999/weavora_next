// Fixed messages returned by the local desktop API, including readable
// prefixes of wrapped driver errors. No invite, room or member fields.
export default {
  主机无效: 'Invalid local host.',
  请求无效: 'Invalid local request.',
  本机请求未通过验证: 'Local authorization failed. Restart Weavora Lite.',
  仅限本机客户端: 'Only the local desktop client can use this feature.',
  '仅接受 POST': 'Only POST is allowed.',
  无效的窗口边缘: 'Invalid window edge.',
  无效的快捷键或系统设置: 'Invalid keyboard shortcut or system setting.',
  窗口尚未就绪: 'The window is not ready.',
  窗口繁忙: 'The window is busy.',
  窗口未响应: 'The window is not responding.',
  系统托盘不可用: 'The system tray is unavailable.',
  无法更新开机启动设置: 'Could not change the launch at startup setting.',
  全局静音快捷键已被占用: 'A global mute shortcut is already in use.',
  无法启动按键说话: 'Could not enable push to talk.',
  '桌面功能仅适用于 Windows': 'Desktop features require Windows.',
  无法搜索附近的房间: 'Couldn’t search for nearby rooms.',
  '找不到附近的房间，请粘贴邀请加入': 'Can’t find nearby rooms. Paste an invite to join.',
  无效的房间信息: 'Invalid room information.',
  '游戏联机需要 Windows 10 或 11 x64 桌面客户端':
    'Game link requires the 64-bit desktop client for Windows 10 or 11.',
  '游戏联机正在使用，请先关闭上一条连接': 'Game link is already in use. Close the previous connection first.',
  '游戏联机已断开，请重新开启。若多次断开，请房主重建房间':
    'Game link disconnected. Turn it on again. If this keeps happening, ask the host to recreate the room.',
  已丢弃非房间游戏数据: 'Discarded game data from outside this room.',
  房间未分配有效的游戏地址: 'This room has no valid game address.',
  '游戏地址与现有网络冲突，请房主重建房间以更换地址':
    'The game address conflicts with another network. Ask the host to recreate the room for a new address.',
  '游戏适配器启动失败，请检查驱动与系统权限':
    'Can’t start the game adapter. Check the driver and Windows permissions.',
  '已取消授权，游戏联机未开启': 'Permission canceled. Game link is off.',
  无法申请游戏适配器权限: 'Can’t request permission to start the game adapter.',
  游戏网络助手未能启动: 'Can’t start the Game link helper.',
  无法验证游戏网络助手身份: 'Can’t verify the Game link helper.',
  '缺少 wintun.dll，请完整解压或重新安装客户端':
    'Missing wintun.dll. Extract the entire archive or reinstall Weavora Lite.',
  '游戏联机驱动文件校验失败，请重新安装客户端': 'Game driver verification failed. Reinstall Weavora Lite.',
  'Windows 无法验证游戏联机驱动的签名，请检查系统证书':
    'Windows can’t verify the game driver signature. Check your system certificates.',
  无法读取系统网络设置: 'Can’t read Windows network settings.',
  无法读取本机网络地址: 'Can’t read local network addresses.',
  '无法开启游戏联机，请关闭重复运行的织界并检查驱动':
    'Can’t start Game link. Close other instances of Weavora Lite and check the driver.',
  无法启动游戏联机驱动: 'Can’t start the Game link driver.',
  无法检查游戏地址是否冲突: 'Can’t check for game address conflicts.',
  无法设置游戏地址: 'Can’t assign a game address.',
  '无法收发测试数据，请检查游戏联机是否仍在运行':
    'Can’t send or receive test data. Check that Game link is still on.',
  '正在测试其他连接，请稍后重试': 'Another connection test is running. Try again shortly.',
  '请先开启游戏联机。若已开启，请关闭后再试。仍无法测试时，请检查 UDP 45320 端口是否被占用':
    'Turn on Game link. If it’s already on, turn it off and back on. If the test still fails, check whether UDP port 45320 is in use.',

  // Player guide
  '怎样加入队友的游戏？': 'How do I join a teammate’s game?',
  '双方使用相同版本的织界和游戏，进入同一房间，点「开始连接」。':
    'Use matching versions of Weavora and the game. Join the same room and both select Connect.',
  '一人在游戏里创建局域网房间，其他人打开局域网列表加入。《冰封王座》1.27 自动搜房仍在试验中。':
    'One player hosts a LAN game. Others join from the in-game LAN list. Automatic discovery for The Frozen Throne 1.27 is experimental.',
  '如果游戏要求输入地址，点开服队友的头像，复制「游戏地址」并粘贴到游戏里。端口以开服方游戏显示为准。':
    'If the game asks for an address, select the game host’s avatar, copy the Game address and paste it into the game. Use the port shown in the host’s game.',
  地址和端口填在同一栏的示例: 'Example for a single address and port field',
  '连不上时，可点队友头像，选择「测试联机」。核对游戏版本和模组，保持防火墙开启，检查是否允许织界和游戏联网。':
    'If you can’t join, select a teammate’s avatar and choose Test link. Check the game version and mods. Keep the firewall on and check that it allows Weavora and the game.',
}
