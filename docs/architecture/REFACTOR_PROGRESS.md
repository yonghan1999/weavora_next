# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。本地治理验收候选 `398fef0`。证据按代码 SHA 索引，文档交接提交不改变实现。

## 隐藏 IPv6 测试时序 · 2026-12-26

- 安全点 `8305cc4`。[Actions #44](https://github.com/yonghan1999/weavora_next/actions/runs/51905920592) 两次均在移动端主持、隐藏 IPv6 时收到第 2 轮，未上传产物。后续授权见[范围](REFACTOR_SCOPE.md)。
- `ff05b44` 仅改 `tests/network/hotspot.spec.ts`。在回环网关暂扣 DTLS，来宾时钟推进到 279 毫秒，确认实际 ICE 已连通后执行第 280 毫秒的检查。断言仅一条传输，再放行握手。保留双方轮次 `[1]`、IPv6、媒体与游戏检查。未改产品、超时、工作流或依赖。
- Chromium 158、Playwright 1.66。本地 `npm run check:tests`、语言、格式、构建通过。两版 562 项默认用例一致。`npm test -- tests/network/hotspot.spec.ts -g 'hosts, hidden IPv6$' --repeat-each=6 --workers=4 --forbid-only` 通过 12/12。临时副本让首轮在握手已有进展时仍发起第二轮，两个方向都检测到 2 条传输并失败。
- `npm test -- tests/network/ --workers=4 --forbid-only` 通过 137，按环境跳过 20，反向应答迟到及握手停滞后信令中断失败。`node tests/with-coturn.mjs tests/network/ --workers=1 --forbid-only` 通过 157，含热点文件 46/46，邮箱重建及 WAN 截止时间失败。两组中的隐藏 IPv6 都通过。其余 4 项分别在原版与修复版单独对照均通过，原因未定，保留原失败。
- [GitHub Actions](https://github.com/yonghan1999/weavora_next/actions/workflows/windows.yml?query=branch%3Arefactor%2Flocal-architecture-0610ce4) 按运行的提交和尝试次数核对远端测试与打包。未合并、发布或部署。

## 本地治理归档

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E6 通过
- F [总体验收](evidence/F.md) · F1–F7 本地验收完成，F8 报告与回退方案已整理

## 结论与待验范围

最终产品代码 `e15ee55`，本地测试候选 `398fef0`，完整复验记录 `c74f4f9`。从候选到 `8305cc4` 只有交接文档。本地治理结束时原分支未动，未合并、推送、发布或部署。

- [最终复验](evidence/F.md#最终浏览器套件) 563/563，无跳过或重试。Go 竞态 49/49、Rust 81/81、TURN 32/32。32 分钟实际会话、超过 4 GiB 的实传及下载比对通过。
- 首轮 561/562。[移动端主持且隐藏 IPv6](evidence/F.md#单例复现诊断与归因) 的轮次失败在基线和候选都复现。另有同 ID 重入发送失败、活动房接任和响应接收范围等原有风险，本轮保留行为。
- [现场待验](evidence/F.md#现场验收与待定事项) 包括 Windows 驱动、UAC、真实游戏和跨网。Linux 386 不能运行，6 个 Python 选配检查因工具缺失跳过。下一步仅在具备授权的隔离设备上按 W1–W5、G0–G6 验证，未达成发布结论。
- [分阶段提交与回退](evidence/F.md#仅供选择的回退方案) 仅为方案。使用其他副本时先检查 Git 与 [恢复步骤](REFACTOR_SCOPE.md)。本地治理至此结束，无待提交产品改动。
