# BGP Graceful Restart Stale Route Validator

零依赖、确定性的 BGP 路由反射器滚动重启验证器。它用虚拟时钟复现双 RR 滚动重启、
旧会话/恢复会话代次并存、Route Refresh 快照与增量撤销交错、BFD 失效、GR/LLGR 残留、
多路径代次混用和 `cluster-list` 回环，并对严格修复引擎与故意保留缺陷的旧引擎执行同一事件脚本。

## 快速开始

要求 Node.js `>= 20`（开发环境使用 Node 24），无需安装依赖。

```bash
npm test                 # 运行 14 个 node:test 属性/场景测试
npm run validate         # 完整 canonical + 旧引擎对照 + 24 个混沌种子，写 reports/validation-report.json
npm run demo             # 终端展示严格通过项与旧引擎复现项
npm run chaos -- 24     # 运行指定数量的确定性混沌种子
./run_checks.sh          # 等价于 npm test && npm run validate
```

可通过环境变量调整验收规模：

```bash
TRAFFIC_PACKETS=12000 CHAOS_SEEDS=8 npm run validate
```

## 默认验收结果

`npm run validate` 在当前环境的确定性模型结果：

- 严格 canonical：13 类独立检查全部通过；`npm test` 共 14 个测试用例全部通过。
- 故障收敛：`1000ms -> 1750ms = 750ms`，低于 `2000ms` 预算。
- 切换流量：`60000/60000` 交付，丢包率 `0.0000%`，低于 `0.01%`。
- 性能模型：吞吐比 `1.003016`（预算 `>= 0.80`），P99 变化 `-0.0667%`（预算 `<= 10%`）。
- 内存：16 个有界表共 `464` 条逻辑状态、约 `427.3 KiB` 估算值，全部未超硬上限。
- 混沌：24 个随机扰动种子全部通过，最大收敛 `766ms`，最大丢包率 `0`，内存上限全部满足。
- 旧引擎：同一事件脚本稳定触发 7 类失败，其中切换丢包率约 `3.29%`，并安装回环/陈旧路径。

这些数值来自可复现的虚拟时钟和转发成本模型；它验证协议状态机与验收不变量，不等同于真实
BGP 线速压测。生产落地时应把同一组检查映射到设备 `show bgp`、BFD、Telemetry 和流量指标。

## 目录结构

| 路径 | 职责 |
| --- | --- |
| `src/config.js` | SLO、内存上限、拓扑和时间预算常量 |
| `src/sim-clock.js` | 确定性最小堆虚拟时钟与事件优先级 |
| `src/bounds.js` | 条目数/估算字节双硬上限 `BoundedMap` 与容量错误 |
| `src/network.js` | BFD 下一跳状态时间线 |
| `src/route-selection.js` | 路由规范化、BGP 风格选路、兼容多路径分组、cluster-list 检查 |
| `src/rr-engine.js` | RR 状态机：会话代次、Adj-RIB 水位、GR/LLGR、删除队列、策略状态、选路 |
| `src/cluster.js` | 双 RR 集群、RR 分区邮箱、归属合并、共识对账、数据包转发 |
| `src/traffic.js` | 确定性流量探针、丢包/延迟窗口和 P99 统计 |
| `src/performance.js` | 吞吐比与 P99 回归预算 |
| `src/scenario.js` | canonical 事故时间线、基线流量和场景运行器 |
| `src/chaos.js` | 固定种子抖动、重复消息和混沌场景 |
| `src/validator.js` | 独立安全不变量与 SLO/内存校验器 |
| `src/validate.js` | 命令行验收入口和 JSON 报告 |
| `src/demo.js` | 人类可读对照演示 |
| `tests/` | 边界、严格安全、旧引擎对照、幂等和混沌测试 |
| `docs/design.md` | 根因、协议修复、状态机和验收映射 |

## 场景时间线

| 虚拟时间 | 事件 | 严格引擎行为 |
| --- | --- | --- |
| `0ms` | 双 RR 建立旧代次会话，48 个稳定前缀和事故前缀 `10.20.0.0/24` 入 RIB | 稳定双路径/稳定前缀基线建立 |
| `900ms` | `edge-1` 撤销事故前缀 v11，先到达 RR-B 旧会话 | 精确删除该会话路径并记录 peer+prefix 水位 |
| `1000ms` | RR-A 开始滚动重启 | 保留 GR Adj-RIB 但 RR-A 停止转发；故障计时开始 |
| `1050ms` | RR-A/RR-B 间 RR 链路分区 | 归属公告进入有界分区邮箱 |
| `1150ms` | BFD 报告主下一跳 `10.200.0.1` 失效 | GR/旧状态不能覆盖 BFD；主路径被标记不可用 |
| `1200ms` | RR-A 恢复，建立 `edge-1/edge-2` generation 2 会话 | 新一代次围栏旧 generation；旧路由进入等待删除表 |
| `1210ms` | 新会话收到 gen2/v12 主路径（BFD 仍 down）和 gen2/v8 备份路径 | 主路径保留但不参与转发；备份路径承载流量 |
| `1290ms` | 旧会话迟到撤销 v11 | 只处理旧会话旧路径，不触碰新会话 gen2/v12 |
| `1305ms` | 旧 Route Refresh 快照携带 gen1/v10 旧前缀 | 被代次围栏和 `(peer,prefix)` 版本水位拒绝 |
| `1320ms` | 新会话上的迟到旧代次撤销 | 因版本/代次低于当前路由而幂等忽略 |
| `1400/1410ms` | 携带自 cluster ID/重复 cluster ID 的反射 | 严格 RR 阻断 `cluster_list_self`/`duplicate_cluster_id` |
| `1600ms` | RR-B 滚动重启 | RR-B 停止转发，Adj-RIB 由 GR 保留 |
| `1700ms` | RR-B 建立 gen2 会话并收到两条兼容路径 | 本地代次与 RR-A 对齐 |
| `1750ms` | RR 分区愈合，刷新归属邮箱并对账 | 两 RR 路径签名一致；记录收敛 `750ms` |
| `1800ms` | BFD 主下一跳恢复 | gen2 双路径进入同一兼容多路径组 |
| `1900ms` | recovery barrier 对账并压缩旧代次 Adj-RIB | 得到唯一路径集合 |
| `2000/2100/2500ms` | GR、等待删除 GC、LLGR 定时器 | 只回收仍处于 stale 会话状态的记录和过期删除项 |

## 核心不变量

1. 同一 `(peer, VRF, prefix)` 的转发意图只能使用当前有效会话代次。
2. 旧 Route Refresh 快照、旧 GR/LLGR 状态和迟到撤销不能复活已被更高版本/代次移除的路径。
3. 迟到撤销必须按 `(session, generation, version)` 精确生效；旧事件不能改写新会话下一跳。
4. BFD 判定失效的下一跳不得因 GR/LLGR 标记而进入转发或多路径集合。
5. 多路径组只合并属性等价且代次队列相同的路径，最大路径数受 `maxPaths` 限制。
6. `Originator-ID`、`CLUSTER_LIST` 重复和本集群 ID 检查阻断 RR 回环。
7. RR 分区恢复后，所有前缀在两个 RR 上的转发签名必须一致。
8. Adj-RIB、等待删除路径、RR 会话、peer 代次、水位、策略状态、分区邮箱和 trace 均有真实条目/字节上限。
9. 未受影响的 48 个前缀在两个 RR 上保持原 generation、下一跳和单路径。

## 作为真实设备/控制器的落地映射

- 为每次会话重建维护单调 `sessionGeneration`（可由 BGP OPEN 时间、重启标记或控制器 fencing token 产生），
  并在 RR 集群间同步最高代次。
- Route Refresh 必须带快照/版本边界；应用快照前检查 `(peer, VPN, prefix)` 的单调版本和撤销墓碑。
- GR/LLGR 保留的是控制面候选，不直接等同于数据面可达；转发前仍需 BFD、路由解析和下一跳健康检查。
- 多路径安装按“同代次 + 同选路属性组”分组；代次切换使用 make-before-break 或先备好兼容路径。
- RR 启用并校验 `CLUSTER_LIST`/`ORIGINATOR_ID`；分区恢复后执行完整 RIB/归属对账和确定性 tie-break。
- 对 Adj-RIB、pending delete、session、policy、tombstone 和消息队列配置硬上限与背压/告警。
- 用本仓库的事件脚本和混沌种子作为 CI 回归集；在真实网络中替换虚拟时钟和流量成本模型为设备遥测。

## 报告

完整机器可读报告由 `npm run validate` 写入 `reports/validation-report.json`，包含每个检查、
流量窗口、性能预算、内存表、旧引擎失败类别和混沌种子结果。
