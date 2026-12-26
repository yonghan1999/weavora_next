# C · 会话生命周期

每批运行 `npm run check:tests`、`node_modules/.bin/tsc --noEmit`、改动文件 Prettier 及工作树与暂存差异检查。下方浏览器命令沿用 A 的本地环境，省略独立的输出目录和 list 报告参数。

## C1 · 退出 ee880e7

`CallLifecycle` 先清当前通话，再同步回调清空游戏和界面。普通退出开始租约交接后同一调用栈即关麦克风。即使交接失败也调用 Room.leave，紧急退出不等主站。重复退出复用已启动的承诺，失败的旧启动只能撤销自己的会话。React 保留刷新前核对当前账号的条件。

`npm test -- tests/rooms/call-lifecycle.spec.ts tests/ui/desktop-locale.spec.ts tests/ui/link-status.spec.ts tests/rooms/saved-rooms.spec.ts tests/rooms/host-transfer.spec.ts --grep 'call-lifecycle|desktop-locale|link-status|saved rooms persist|promotion and host handoff|leaving during|only guest takes over' --workers=2 --forbid-only` 14/14 通过，新增 3 项用控制承诺检查即时顺序和拒绝路径。其余覆盖原桌面退出、授权迟到、重进与主持交接。

## C2 · 入房 219cbff

CallLifecycle 单独管理在途请求，退出时先发 abort。等待上次主持交接后才可进入，拒绝重复请求并关闭已准备的租约，校验父小队和语音类型，再次核实取消、账号、退出和并发通话。旧请求的 finally 只能清自己的标记。主站原有申请、发布与超时不变。

`npm test -- tests/rooms/call-lifecycle.spec.ts tests/rooms/room-publication.spec.ts tests/ui/player-review.spec.ts tests/rooms/saved-rooms.spec.ts --grep 'call-lifecycle|room-publication|LAN toggles|vanished destination|saved rooms persist|dismissal cancels' --workers=2 --forbid-only` 18/18，另过 `npm run check:languages`。4 项新测试覆盖交接中取消、旧请求与重复准备结果、账号或会话切换、错误小队和活动类型。

## C3 · 通话启动 82df60f

`startCall` 按主站租约、普通建房、普通加入区分参数，保留原网络选择及租约覆盖、语音静音、加入凭据与方向。只允许当前 Room 处理租约和游戏回调。启动异常按原顺序关租约、界面、语音并撤销匹配的会话。

`npm test -- tests/rooms/saved-rooms.spec.ts tests/rooms/room-channels.spec.ts tests/invites/guest-first.spec.ts tests/media/voice.spec.ts tests/rooms/call-lifecycle.spec.ts --grep 'call-lifecycle|failed startup|removal stops|promotion and host handoff|saved rooms persist|switching room views|manual internet invitation|guest-first admission|denied or late permission|microphone →' --workers=2 --forbid-only` 16/16，另过 `npm run check:languages`。首跑 14/15，新增移除测试对不存在的提示节点使用了要求节点存在的 Playwright 文本断言。改为立即检查提示数为零，单跑 1/1。再加一次建房故障，验证麦克风关闭计数、释放请求和主动重建。最终组合含两项新增测试，无超时调整。

## C4 · 游戏开关 03588ca

`GameSession` 仅持有关闭、发现和收包能力，使用当前会话谓词和桥实例双检查。取消先移除实例再关桥。只有用户入口能开新桥，保留桌面实现的 90 秒超时和失败提示。

`npm test -- tests/game/game-session.spec.ts tests/game/game-probe.spec.ts tests/ui/link-status.spec.ts tests/ui/desktop-locale.spec.ts tests/game/war3.spec.ts --workers=2 --forbid-only` 19/19，另过 `npm run check:languages`。新增 2 项测试覆盖同步关闭回调、打开抛错、失败后主动重试、旧会话和数据去向。A2 的浏览器时钟测试和 WAR3 合成流量均通过。未运行真实游戏或 Windows UAC。
