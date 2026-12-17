export default {
  有公网映射: 'Public IP found',
  仅返回非公网地址: 'Private IP only',
  节点不可达: 'Unreachable',
  检测超时: 'Timed out',
  未返回公网映射: 'No public IP',
  'WebRTC 不可用': 'WebRTC unavailable',
  已取消: 'Canceled',
  中心服务器: 'Main server',
  '更换主站或只玩局域网，请先退出账号。':
    'Sign out to change the main server or play on a local network only.',
  '使用房间号时，双方要选同一个中心。': 'Use the same main server to join by room number.',
  恢复默认中心: 'Restore default server',
  '中心连接未加密，房间号等信息可能被截获或篡改。请核对六位校验码。':
    'This connection is unencrypted. Room numbers and other data can be read or changed in transit. Compare the six-digit codes.',
  建房邀请服务: 'Invite service for new rooms',
  '自动选择（推荐）': 'Automatic (recommended)',
  指定公共节点: 'Public servers',
  已不在目录: 'No longer listed',
  上次选择: 'Last used',
  中心: 'Main',
  公共: 'Public',
  自定义邀请地址: 'Custom invite address',
  只用手动交换: 'Manual invites only',
  '获取中…': 'Loading…',
  刷新公共节点: 'Refresh servers',
  '目录内共 {count} 个节点': 'Servers listed · {count}',
  刷新后可指定其他公共节点: 'Refresh to see more servers.',
  '自动选择可用的邀请服务，获取列表失败时尝试连接中心。':
    'Choose a service automatically. If the list is unavailable, try the main server.',
  '建房时只用所选服务。连不上时，可切回自动选择。':
    'New rooms use this service only. Switch to Automatic if it fails.',
  '用自己的服务发送邀请，不会分配房间号。支持 WS 和 WSS。':
    'Use your own WS or WSS service. Room numbers are unavailable.',
  '建房时不用邀请服务，需要和队友互发邀请和应答。':
    'Exchange invites and replies manually without an invite service.',
  '该服务未加密，连接信息可能被截获或篡改。':
    'This service is unencrypted. Connection details can be read or changed in transit.',
  已停用在线邀请: 'Online invites off',
  仅手动邀请: 'Manual invites',
  自定义邀请服务: 'Custom service',
  自定义中心: 'Custom server',
  指定邀请服务: 'Selected service',
  自动选择邀请服务: 'Automatic',
  '最多保留 {count} 个节点，请先移除不需要的地址':
    'You can use up to {count} servers. Remove unused entries first.',
  '正在检查这台电脑的联机条件…': 'Checking your connection…',
  '进不了房间？先检查自己的网络。': 'Trouble joining? Test your network.',
  连接检测: 'Connection test',
  '检测中…': 'Checking…',
  重新检测: 'Test again',
  检测连接: 'Test connection',
  '仅本次使用默认联机辅助。': 'Using the default servers for this test only.',
  '检测服务会看到你的网络地址。': 'Test servers can see your IP address.',
  检测详情: 'Test details',
  网络在线: 'Online',
  网络离线: 'Offline',
  '支持 WebRTC': 'WebRTC available',
  'STUN 未启用。检测时临时使用小米、芒果 TV 和哔哩哔哩节点。':
    'STUN is off. This test uses Xiaomi, Mango TV, and Bilibili servers.',
  '已启用默认 STUN 节点（小米、芒果 TV、哔哩哔哩）。':
    'Default STUN servers are on (Xiaomi, Mango TV, Bilibili).',
  '检测时使用高级网络设置中的 STUN 节点。': 'This test uses the STUN servers in Advanced settings.',
  本机: 'This device',
  '未获取公网映射。请尝试其他节点，或检查 UDP、VPN 和 WebRTC 权限。':
    'No public IP mapping found. Try other servers or check UDP, VPN, and WebRTC permissions.',
  '不同节点或网络接口可能返回不同的地址。':
    'Different servers and network adapters may report different addresses.',
  '耗时指获取映射的时间。检测到公网 IP 不代表允许入站连接。':
    'Times show how long it took to get a mapping. Incoming connections can still be blocked.',
  '查询中…': 'Looking up…',
  '通过 ipify 查询网页出口 IP': 'Check web IP with ipify',
  网页出口: 'Web IP',
  '代理或 VPN 可能改变网页出口。这个地址不会加入邀请。':
    'A proxy or VPN can change your web IP. Invites do not include this address.',
  '未能查询网页出口，请检查网络或稍后重试。':
    'Web IP lookup failed. Check your connection or try again later.',
  联机方式: 'Play mode',
  在线联机: 'Online play',
  和不同地方的队友一起玩: 'Play across networks',
  同一网络: 'Local network',
  仅限连到同一路由器的队友: 'Same router only',
  '离开房间后可更换联机方式和邀请服务。': 'Leave the room to change play mode or invite service.',
  '游戏联机已开启。': 'Game link on.',
  '游戏联机未开启。': 'Game link off.',
  '此模式会关闭在线邀请，清空联机辅助和自选的建房服务。':
    'Local play turns off online invites and clears connection helpers and your invite service selection.',
  '联机辅助已关闭，和异地队友连接时可能遇到困难。':
    'Connection helpers are off. Joining friends on other networks may be harder.',
  开启辅助: 'Enable helpers',
  '邀请服务未加密，请只接受可信邀请。使用房间号时，请核对六位校验码。':
    'Invites are unencrypted. Only accept trusted invites. Compare the six-digit codes when using a room number.',
  高级网络设置: 'Advanced settings',
  联机辅助: 'Connection helpers',
  '辅助查找 IPv6 直连线路': 'Help find direct IPv6 connections',
  '自动联机时，允许织界在本机查找临时 IPv6 地址并与队友交换。关闭后仍可使用常规 IPv6 直连。':
    'Let Weavora look for a temporary IPv6 address on this PC and share it with teammates when connecting automatically. Standard IPv6 connections still work with this off.',
  '请先离开房间，再切回在线联机。': 'Leave the room before switching to online play.',
  '添加辅助节点会切回在线联机。': 'Adding servers switches you to online play.',
  '修改后点「完成」，旧的手动邀请会失效，已加入的队友不受影响。':
    'Select Done to apply. Old manual invites will expire. Connected players can stay.',
  '辅助节点帮助不同网络的队友找到彼此，会看到你的网络地址。':
    'These servers help players connect across networks and can see your IP address.',
  'STUN 节点 · 每行一个': 'STUN servers · one per line',
  添加国内节点: 'Add China servers',
  添加国际节点: 'Add global servers',
  '关闭 STUN': 'Turn off STUN',
  网络设置: 'Network settings',
  语音设置: 'Voice settings',
  '试试麦克风，调节音量和降噪': 'Test your mic and adjust audio',
  联机辅助已关闭: 'Helpers off',
  检测服务会看到你的网络地址: 'Test servers can see your IP',
  '前往网络设置，开启联机辅助': 'Enable in Network settings',
  '检测失败，请检查网络后重试。': 'Test failed. Check your connection and try again.',
  游戏连接测试: 'Game connection',
  '等待队友回复…': 'Waiting for a reply…',
  测试通过: 'Connected',
  部分收到: 'Partial response',
  '游戏可能会卡顿。建议双方先暂停下载，再测一次。':
    'You may notice lag. Both players can pause downloads and try again.',
  没收到队友的回复: 'No response',
  '{received}/{sent} 次回复': '{received}/{sent} replies',
  未完成测试: 'Test incomplete',
  '自动测试 10 次，约需 4 秒': '10 checks in about 4 seconds',
  测试中: 'Testing',
  重新测试: 'Test again',
  测试联机: 'Test link',
  '平均延迟　{time}': 'Average ping  {time}',
  '丢包　{loss}%': 'Packet loss  {loss}%',
  '请确认双方使用同一版本，并检查防火墙是否允许织界联网。':
    'Use the same version and make sure both firewalls allow Weavora.',
  请在网络设置中检查中心服务器地址: 'Check the main server address in Network settings.',
  '无法获取公共节点目录，请检查网络或稍后重试':
    'Server list unavailable. Check your connection or try again later.',
  '所选邀请服务已离线或移出目录，请在网络设置中重新选择':
    'This invite service is offline or no longer listed. Choose another in Network settings.',
}
