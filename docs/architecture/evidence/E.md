# E · 跨端与长期边界

## E1 · 本地桥 38078e3

Go 入口已在独占锁保护下启动，授权前先安装读取协程，原子指针只发布成功得到的 Tunnel。写锁同时保护超时和普通消息。原有取消、探针和 watcher 的关闭次序保留。两个方向的帧循环分别命名，其余编排仍在 bridge，没有新协程或计时器。未触及本机鉴权、地址和包的独立检查。

新增本机 WebSocket + net.Pipe 测试，读端取消但模拟帮助进程迟到成功，拒绝晚到进度、不发 ready、管道关闭且只关闭一次，下一次手动请求能取得适配器。原实现 `03ad8fb` 上 `go test -race -count=1 -run 'TestBridge|TestRuntimeRouteConflict' ./internal/game` 通过。改后 `gofmt -l` 无输出，`go vet ./internal/game`、`go test -count=1 ./internal/game`、`go test -race -count=1 -v ./internal/game` 通过，17 个顶层项含 FuzzPacket 种子。未启动 Wintun 或 UAC。

## E2 · UDP 识别规则 f2455ab

Windows 仍独占表读取及同会话进程校验。纯匹配只接收表、规则和名字查询，先按可用行数界定无符号计数，再转 int。原 x64 行为与内置规则未变。原合成表测试体逐字迁移，本机只新增测试规则，验证第二规则、同端口不同进程、同进程不同端口、已命中不再查、实际规则表不被改变。真实窗口和套接字测试仍有 Windows 标签。

`gofmt -l`、`go vet ./internal/game`、`go test -count=1 ./internal/game`、`go test -race -count=1 -v ./internal/game` 通过，19 个顶层项。改前和改后均通过 `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 GOPROXY=off go test -c -o "$CHECK_DIR/game.test.exe" ./internal/game`，改后同配置 vet 通过。附加的 `GOOS=linux GOARCH=386 CGO_ENABLED=0 GOPROXY=off go test -run UDPActivity ./internal/game` 在当前内核 exec format error，无 i386 模拟器，拆开检查 -c 及 vet 通过。Linux 386 未运行，Windows 仅交叉编译。

## E3 · 新游戏规则 6512db5

已存在注册表注入和 PeerAdapter 生命周期，无需改通用引擎。新增测试在独立数组中注入主动规则，模拟本地识别、发现、单独开关、成员许可和 gameGeneration 变化，核实旧证据失效、当前成员独享探测、退出清理，内置注册表未变。

`npm run check:tests`、`node_modules/.bin/tsc --noEmit`、Prettier 与 `npm test -- tests/game/game-adapters.spec.ts tests/game/war3.spec.ts --workers=2 --forbid-only` 通过，16/16。流量与时钟模拟，无实际新增游戏。
