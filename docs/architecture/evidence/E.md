# E · 跨端与长期边界

## E1 · 本地桥 38078e3

Go 入口已在独占锁保护下启动，授权前先安装读取协程，原子指针只发布成功得到的 Tunnel。写锁同时保护超时和普通消息。原有取消、探针和 watcher 的关闭次序保留。两个方向的帧循环分别命名，其余编排仍在 bridge，没有新协程或计时器。未触及本机鉴权、地址和包的独立检查。

新增本机 WebSocket + net.Pipe 测试，读端取消但模拟帮助进程迟到成功，拒绝晚到进度、不发 ready、管道关闭且只关闭一次，下一次手动请求能取得适配器。原实现 `03ad8fb` 上 `go test -race -count=1 -run 'TestBridge|TestRuntimeRouteConflict' ./internal/game` 通过。改后 `gofmt -l` 无输出，`go vet ./internal/game`、`go test -count=1 ./internal/game`、`go test -race -count=1 -v ./internal/game` 通过，17 个顶层项含 FuzzPacket 种子。未启动 Wintun 或 UAC。
