# BGP RR 滚动重启陈旧路由验证器设计

## 1. 问题根因

事故不是单一 BGP 消息错误，而是多个时间维度的状态被错误合并：

- **会话代次分裂**：RR-A 重启后产生 recovery session generation 2；RR-B 仍保留同一 peer 的
  old session generation 1。旧 RR 状态和新会话状态同时存在。
- **快照与增量乱序**：Route Refresh 快照可能来自撤销前的版本；若引擎只按 prefix 覆盖而不比较
  `(peer, prefix)` 版本水位，`version=10` 的旧快照会在 `version=11` 撤销之后重新写入 Adj-RIB。
- **GR/LLGR 凌驾数据面**：GR 保留 Adj-RIB 的目的是减少控制面中断，但不能证明下一跳仍可达。
  BFD 已报 `10.200.0.1` down 时，旧路径仍被当作可转发候选。
- **多路径跨代次合并**：选路器把 gen1 旧路径、gen2 新路径和另一个健康下一跳放入同一 ECMP 组，
  导致无效下一跳和陈旧转发意图同时安装。
- **RR 反射环**：未严格检查 `CLUSTER_LIST`/`ORIGINATOR_ID` 时，携带本集群 ID 或重复 cluster ID
  的路由会被再次反射，形成 RR 间循环和翻转。
- **分区恢复缺少屏障**：RR 链路分区期间各 RR 独立学习；愈合后若不交换代次所有权并对账路径签名，
  两个 RR 可能长期保留不同路径集合。
- **无界状态风险**：快照、墓碑、等待删除和策略计数若没有容量上限，滚动重启 + 乱序消息可能造成
  内存放大。

## 2. 修复模型

### 2.1 代次围栏

每个 RR 维护 `peerGenerations: Map<peerId, Owner>`。会话打开时记录单调 `generation`：

- 新 generation 大于本地 owner 时，将该 peer 所有更低 generation 的 Adj-RIB 路由标记为
  `superseded_generation`，并为每条旧路径创建有界 `PendingDelete`。
- 接收路由时，若 `route.generation < owner.generation`，直接拒绝写入当前 Adj-RIB。
- RR 分区期间，归属公告进入 `partitionOutbox`；链路恢复后按时间顺序投递并合并最高 generation。
- 合并后再次执行围栏和全量选路，保证分区恢复得到唯一集群口径。

该模型对应真实实现中的 session incarnation、BGP restart marker、OPEN 时间戳或 SDN 控制器 fencing token。

### 2.2 版本水位与墓碑

水位键为 `peerId + routeKey`，而不是仅 `routeKey`。这样 edge-1 的撤销版本不会错误压制
edge-2 同一前缀的独立版本序列。

每条接收路由必须满足 `route.version >= watermark.version`。撤销更新水位为墓碑；旧快照、重复快照和
迟到撤销不能降低水位。撤销处理还检查目标路由的 generation/version：

- 旧 session 的旧路由可以被对应旧撤销精确删除。
- 新 session 上的迟到旧代次撤销若低于当前路由，只记录 `late_withdrawal_ignored`，不删除或改写
  gen2/v12 的新下一跳。
- 重复撤销幂等：目标不存在时记录 `withdrawal_idempotent_miss`，不产生副作用。

### 2.3 BFD 与 GR 资格

路由候选必须同时满足：

- RR 在线且会话未处于 `down`；
- 路由未被代次围栏标记；
- 策略接受；
- cluster-list/originator 无环；
- BFD/网络模型认为 next-hop 可达；
- 符合当前 peer generation。

`gr-stale` 会话中的路由只有在 BFD 仍 up 时才可作为临时候选；BFD down 立即从转发集合排除。
GR/LLGR 定时器只回收仍处于 stale session 状态的记录，不会删除已经恢复会话的路由。

### 2.4 确定性选路与多路径

选路比较顺序为：

1. `localPref` 高者优先；
2. AS path 短者优先；
3. MED 低者优先；
4. external 优先于 reflection；
5. IGP cost 低者优先；
6. next-hop、peer、session、adjKey 字典序保证可复现。

多路径组只包含与最佳路径具有相同 `generation` 和相同选路属性元组的候选，并受 `maxPaths=8` 限制。
Canonical 事故中最终 P 前缀有两条 gen2 兼容路径：

- `10.200.0.1`：edge-1 新会话主路径，BFD 在 1800ms 恢复；
- `10.200.0.2`：edge-2 新会话备份路径，始终健康。

BFD 故障窗口内只安装 `10.200.0.2`，因此流量不丢；BFD 恢复后组成同一 gen2 ECMP 组。

### 2.5 RR 环预防与共识

反射前检查：

- `CLUSTER_LIST` 不得有重复 cluster ID；
- `ORIGINATOR_ID` 不得等于接收 RR 的 router ID；
- 来自 reflection 的路由不得携带接收 RR 自身 cluster ID。

每个 RR 为每个前缀生成转发签名：

```text
g<generation>:n<sorted-next-hops>:p<path-count>
```

分区愈合和 recovery barrier 后，校验器比较两个 RR 的全部签名。Canonical 时间线在 1750ms
首次达到一致安全集合，相对 1000ms 故障标记收敛时间为 750ms；1900ms 最终压缩旧 Adj-RIB 并确认
双路径集合。

### 2.6 有界内存

所有关键状态使用 `BoundedMap`，同时限制条目数和估算字节数：

- RR sessions / peer generations；
- Adj-RIB-In / Local-RIB / forwarding；
- pending deletes；
- policy state；
- route watermarks / tombstones；
- partition outbox；
- trace ring。

写入超限时抛出 `CapacityError`，引擎记录 `memory_bound_rejected` 并由测试直接验证容器硬上限。
Canonical 默认规模的 16 张表共 464 条记录、约 427.3 KiB 估算值。

## 3. 事件与时间确定性

`SimClock` 使用最小堆，事件按 `(time, priority, sequence)` 排序。所有场景事件和流量探针在运行前
由固定种子生成，因此混沌结果可重复。`TrafficSimulator` 生成 60,000 个探针，按确定性哈希计算
查询延迟和窗口统计；性能预算使用同一成本模型比较健康基线和事故窗口。

指标口径：

- 收敛时间：故障标记到两个 RR 首次路径签名一致且无未解决 mismatch 的虚拟时间差。
- 丢包率：`forwardPacket` 返回无有效路径或循环的探针数 / 总探针数。
- 吞吐比：`baselineMeanLatency / incidentMeanLatency`，等价于模型服务容量反比。
- P99 回归：`(incidentP99 - baselineP99) / baselineP99`。

## 4. 验证策略

测试分为四层：

- `tests/bounds.test.js`：容量和字节上限。
- `tests/canonical-safety.test.js`：严格场景的全部安全、SLO、内存和稳定性断言。
- `tests/legacy-reproduction.test.js`：同一脚本在 legacy 模式必须失败，并复现指定危害类别。
- `tests/idempotency.test.js`：重复更新、重复撤销和旧代次撤销的幂等性。
- `tests/chaos.test.js`：16 个随机种子安全通过及固定种子确定性。

`src/validator.js` 还可对任意运行结果执行 13 类独立检查，而不是只依赖引擎内部状态。

## 5. 从模型到生产

该验证器是协议语义和回归模型，不是真实数据面。生产验收应补充：

- 在容器或虚拟拓扑中运行真实 FRR/BIRD/厂商 BGP，注入 `tc netem`、BFD down 和进程重启；
- 用 Route Refresh、GR/LLGR 定时器和 EOR 边界验证消息顺序；
- 采集每 RR Adj-RIB、pending delete、session generation、policy 计数和内存；
- 用真实流量发生器测量收敛、丢包、吞吐和 P99；
- 将本仓库的事件序列转换为故障注入编排和 CI 黄金报告。
