# B · RTC 连接所有权

## B1 · 连接主表 74840aa

`src/rtc/peerLinks.ts` 持有协商集合与当前映射。Room 只读两张表，原有 3 处 set 和 2 处 delete 收拢到一个登记点和一个按实例释放点。允许正在协商的 mesh 已占位、直连探测与旧主连接同时存在。dial 允许原引用消失，mesh 的异步授权仍严格比较原引用、密钥和 meshEpoch。5 处测试布置改用相同登记方法，原断言保留，增加竞争登记与过期释放保护。

- `npm run check:tests`、`node_modules/.bin/tsc --noEmit`、改动文件 Prettier、`git diff --check` 和暂存检查通过。复跑报告后 Room 对 links/pending 直接集合写入 0，PeerLinks 共 4 处，运行时依赖环 0。
- `node tests/with-coturn.mjs tests/rtc/path-ownership.spec.ts tests/rtc/rtc.spec.ts tests/rtc/rtc-admission.spec.ts tests/rtc/parallel-mesh.spec.ts tests/rtc/mesh-turn.spec.ts tests/network/probe-ice.spec.ts tests/media/media-health.spec.ts tests/network/join-race.spec.ts --workers=1 --forbid-only` 28/28 通过。按现有 CI 和 Alpha6 记录，在仓库外临时目录解包 Debian 13 已签名索引中的 coturn 4.6.1 及缺失的运行库，校验 SHA-256。使用 WEAVORA_TEST_COTURN_BIN、WEAVORA_TEST_COTURN_LIB，未安装系统服务。测试仅本机。

## B2 · 直连升级 6920760

`DirectUpgrades` 按成员持候选的原实例、新实例和创建时 meshEpoch。接管时再次核对两条连接、原 call、代次以及已提交或排空。Room 仍负责活跃成员、密钥、文件批准、音轨与共享，PathSwitch 的判定和计时不变。游戏先迁移，文件确认后转移共享引用，原通道等同一新连接上的配对回执或 2500ms 清理。已提交且旧通道失败时保留提前接管。新增同 call 假实例、过期取消及错代次断言。

```sh
node tests/with-coturn.mjs tests/rtc/path-ownership.spec.ts tests/network/path-switch.spec.ts tests/network/probe-ice.spec.ts tests/rtc/rtc-club.spec.ts tests/rtc/rtc-turn.spec.ts --grep 'path-ownership|path-switch|probe-ice|migrates off TURN|stranded direct offer|upgrades in place|in parallel, then upgrades' --workers=1 --forbid-only
```

16/16 通过，包括真 coturn 回环上的共享观看与下载迁移、替换搁置探测、两种换线。首次 Prettier 提示一处折行，修正并用 diff 确认仅此一行空白差异。重新通过 `npm run check:tests`、`node_modules/.bin/tsc --noEmit`、Prettier 和 `npm test -- tests/rtc/path-ownership.spec.ts tests/network/path-switch.spec.ts tests/network/probe-ice.spec.ts --workers=1 --forbid-only` 11/11。无真实跨网结论。
