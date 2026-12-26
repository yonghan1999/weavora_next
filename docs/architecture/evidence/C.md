# C · 会话生命周期

每批运行 `npm run check:tests`、`node_modules/.bin/tsc --noEmit`、改动文件 Prettier 及工作树与暂存差异检查。下方浏览器命令沿用 A 的本地环境，省略独立的输出目录和 list 报告参数。

## C1 · 退出 ee880e7

`CallLifecycle` 先清当前通话，再同步回调清空游戏和界面。普通退出开始租约交接后同一调用栈即关麦克风。即使交接失败也调用 Room.leave，紧急退出不等主站。重复退出复用已启动的承诺，失败的旧启动只能撤销自己的会话。React 保留刷新前核对当前账号的条件。

`npm test -- tests/rooms/call-lifecycle.spec.ts tests/ui/desktop-locale.spec.ts tests/ui/link-status.spec.ts tests/rooms/saved-rooms.spec.ts tests/rooms/host-transfer.spec.ts --grep 'call-lifecycle|desktop-locale|link-status|saved rooms persist|promotion and host handoff|leaving during|only guest takes over' --workers=2 --forbid-only` 14/14 通过，新增 3 项用控制承诺检查即时顺序和拒绝路径。其余覆盖原桌面退出、授权迟到、重进与主持交接。
