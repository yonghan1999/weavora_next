# 织界 Lite 本地治理进度

[范围、环境与恢复步骤](REFACTOR_SCOPE.md) · 2026-12-26 · 0.6.0 Alpha6

- 固定基线 `0610ce4bc5c8097d26a4a595f2e683331cd8e634`，原分支 `work`。本地 `refactor/local-architecture-0610ce4`，目录 `/workspace/weavora_next`。
- 初始工作树干净，文档检查点 `043b9db`。当前未发现用户改动、授权变更或待决操作。只在本分支提交。
- 最近已验证代码及本批前安全点 `2ea3193`。证据按代码 SHA 索引，文档交接提交不改变实现。

- A [基线与测试保护](evidence/A.md) · A0–A3 通过
- B [连接所有权](evidence/B.md) · B1、B2 通过
- C [会话生命周期](evidence/C.md) · C1–C4 通过
- D [消息与业务](evidence/D.md) · D0–D3d 通过
- E [跨端与边界](evidence/E.md) · E1–E6 通过
- F [总体验收](evidence/F.md) · F1–F3 通过，F4 已定位基线失败，F5 待验证

## F5 · 游戏逐次发送和文件重绑定

只处理 tests/rtc/path-ownership.spec.ts 的迁移观测盲点。Room.game 的每次调用必须新增且只新增一条正确的游戏发送，保留最后事件和完整顺序断言。旧文件关闭晚到后新通道须接受有效零偏移检查点并回送 resume，保留用户暂停。主执行者只改测试与本次记录，不碰产品、时限和网络策略。先看差异，再跑 npm run check:tests、tsc --noEmit、Prettier、path-ownership、path-switch、probe-ice、file-transfers 及 git diff --check，临时变异应被三种释放方式分别检出。独立通过后提交，随后验证长会话与完整大文件。

2ea3193 首轮 561/562，隐藏 IPv6 单例原样在两版均失败。TURN 32/32，TCP、TLS 各 1/1。六个选配脚本跳过，Windows、跨网未验。见 [F](evidence/F.md)。
