# F · 本地验收与独立审查

基线与工具版本见[范围](../REFACTOR_SCOPE.md)。候选有变化时按下文标明验证覆盖。除特别说明外均为本机回环、内存库或隔离夹具。沿用已安装的锁文件依赖和现有工具，Cargo 离线。CHECK_DIR 指仓库外新建的临时目录，输出独立保存，避免覆盖已有构建或测试目录。

## F1 · 候选 ce8d874

- `git diff --check 0610ce4..HEAD` 通过，候选之后仅交接。对照包管理、工作流、版本及项目约定均未修改。只读审查已启动。Rust 在工作树用 E4a 的 fmt、test、Clippy 及 `cargo build --locked --manifest-path server/Cargo.toml` 通过，81 项通过，失败、忽略均 0。主站产物用作 WEAVORA_SIGNAL_BIN。`npm test -- --list --forbid-only` 发现 78 文件、561 项，尚未据此计通过。
- 在 `git archive ce8d874` 解包目录链接已有 node_modules，运行 `npm run check:languages`（1396 处中文调用、1457 个英文条目）、`npm run check:tests`、`npm run build`（含 tsc --noEmit）全部通过。Vite 有原有体积警告，入口 940.00 kB，gzip 311.56 kB。
- 在同一归档构建后运行 `GOPROXY=off go test -count=1 ./...`、`go vet ./...` 和 `go -C server/bench test ./...` 通过。7 包有测试，cmd/signald、internal/game/driver 和 bench 无测试。首次普通 Go 命令不启用浏览器。随后 `WEAVORA_BROWSER_TEST=1 go test -race -count=1 -json ./...` 49 个顶层项全过，无跳过，含本机嵌入式客户端和 IPv6 回环浏览器收集。
- 导出 `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 GOPROXY=off`，`go test -c -o "$CHECK_DIR/f-win/" ./...` 和 `go vet ./...` 均通过，生成 7 个测试程序，未在 Windows 运行。
