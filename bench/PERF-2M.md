# 2M 行规模性能对比（Dashboard / Records / 筛选）

> 测量对象：`token_records` **1,999,710 行 / 981MB** 的真实库副本（1000 天 × 2000 行，3 provider / 8 model / 5 user_agent / 4 vk）。
> 本轮改动：删全时段成本与 Top Models、日粒度归档区（`token_daily_total`）、`agent` / `user_agent` 索引、聚合显式日期上界、Records 30 天窗口、`loadActiveModelSet` 60s 缓存。

## 方法

| 项 | 说明 |
|---|---|
| SQL 层 | `bench/perf-compare.mts`，同一进程内先整表读一遍预热 page cache，再在 `API_CACHE_TTL_MS=0`（关掉 10s SELECT 缓存）下测「改前查询集合」与「改后查询集合」 |
| 「改前」怎么来的 | 用同一份代码的等价 SQL 复现：已删除的 `groupBy:model/range:all` 查询、无日期上界的聚合、`NOT INDEXED` 强制全表扫描（模拟补索引之前的计划） |
| HTTP 层 | `bench/perf-http.mjs`，起 `build/server.js` 打真实接口（含验签、JSON 序列化、gzip） |
| 环境 | Windows / Node 24 / better-sqlite3 13 / `cache_size=-2000` |

复现：

```bash
npm run build
node -e "const D=require('better-sqlite3');new D('data/token-tracker.db',{readonly:true}).backup('/tmp/perf.db')"
API_CACHE_TTL_MS=0 SQLITE_DATABASE_PATH=/tmp/perf.db npx tsx bench/perf-compare.mts
SQLITE_DATABASE_PATH=/tmp/perf.db node bench/perf-http.mjs
```

两个脚本都会先把副本洗成可登录状态（`perf-http.mjs` 删登录 key/TOTP、`perf-compare.mts` 开头跑一轮归档并推进 cutoff），**只改副本，不动 `data/token-tracker.db`**（路径守卫见脚本头部）。

## 1. Dashboard

### range=7d（SQL 层）

| 查询 | 改前 | 改后 | 倍数 |
|---|---:|---:|---:|
| 全时段总量 | 657ms | 54ms | 12.2× |
| 全时段 Top Models（已删除） | 3442ms | 0ms | — |
| 365 天热力图 | 1053ms | 133ms | 7.9× |
| date（趋势） | 14ms | 12ms | 1.1× |
| date-model（成本/堆叠） | 17ms | 17ms | 1.0× |
| model（Top 5 Models） | 11ms | 10ms | 1.0× |
| hourly（24h 分布） | 11ms | 11ms | 1.0× |
| date-agent（Top 5 Agents） | 16ms | 15ms | 1.1× |
| latency（游标 + p50） | 257ms | 41ms | 6.3× |
| **三项主要开销合计** | **5152ms** | **187ms** | **27.5×** |

### range=30d（SQL 层）

| 查询 | 改前 | 改后 | 倍数 |
|---|---:|---:|---:|
| 全时段总量 | 662ms | 71ms | 9.3× |
| 全时段 Top Models（已删除） | 3388ms | 0ms | — |
| 365 天热力图 | 1135ms | 122ms | 9.3× |
| date（趋势） | 78ms | 79ms | 1.0× |
| date-model（成本/堆叠） | 104ms | 109ms | 1.0× |
| model（Top 5 Models） | 63ms | 64ms | 1.0× |
| hourly（24h 分布） | 68ms | 69ms | 1.0× |
| date-agent（Top 5 Agents） | 96ms | 96ms | 1.0× |
| latency（游标 + p50） | 226ms | 219ms | 1.0× |
| **三项主要开销合计** | **5185ms** | **193ms** | **26.9×** |

说明：

- 三项主要开销（全时段总量 + 全时段 Top Models + 365 天热力图）与 range 无关，是每次打开 Dashboard 都要付的固定成本；后两项现在来自归档区，`range` 只影响 raw 那几条。
- latency 行两列是**同一份代码跑两次**：第一列付 `loadActiveModelSet` 的一次性加载（~200ms），第二列命中 60s 缓存。改前它每个请求都付一次，这是本次顺带修掉的一处。
- date / date-model / model / hourly / date-agent 五行代码未变，数字差异是测量噪声（±10%）。

### HTTP 层（`/api/dashboard`，含 gzip）

无 SELECT 缓存（真实计算量）：

| 请求 | 耗时 | 响应体 |
|---|---:|---:|
| `range=7d` 进程首次 | 594ms | 172KB |
| `range=7d` 再次 | **295ms** | 172KB |
| `range=30d` | 804ms | 392KB |
| `range=7d&provider=openai` | 387ms | 140KB |

生产默认（10s SELECT 缓存）：

| 请求 | 耗时 |
|---|---:|
| `range=7d` 首次（冷） | 514ms |
| `range=7d` 10s 内 | **54ms** |
| `range=30d` 首次（冷） | 643ms |
| `range=30d` 10s 内 | 242ms |

改前 HTTP 端到端没有直接测（旧构建未保留），按 SQL 层合计 5.1s + 响应序列化估算为 **5.2–5.8s**；这一估算与最初在同一个库上手工测得的 5.8s 一致。

## 2. Records

30 天窗口的作用是**口径与保留策略**（明细只服务最近一个月），不是性能：

| 查询 | 改前 | 改后（30 天窗口） | 倍数 |
|---|---:|---:|---:|
| 第 1 页（offset 0） | 0ms | 0ms | — |
| 第 501 页（offset 25000） | 2ms | 1ms | 1.3× |
| 第 1 页 + provider 筛选 | 0ms | 0ms | — |
| `COUNT(*)`（分页总数） | 24ms | 2ms | 9.6× |

HTTP 层：

| 请求 | 耗时 | 响应体 |
|---|---:|---:|
| `GET /api/records?limit=50` | 10ms | 23KB |
| `GET /api/records?page=501` | 8ms | 24KB |
| `GET /api/records?provider=openai` | 177ms | 21KB |

翻页本身一直是索引定位（`ORDER BY created_at DESC LIMIT 50`），与库大小无关 —— 所以 Records 的收益只在 `COUNT(*)`（24ms → 2ms）。「带筛选 177ms」是筛选参数解析（provider 名反查 distinct）的成本，与 Records 窗口无关。

## 3. 筛选项

五项选项值的来源：`DISTINCT provider` / `DISTINCT (model, provider)` / `DISTINCT user_agent`（再派生 agent 名）/ `DISTINCT agent`（= vk 名）/ `DISTINCT device_id`（回 `devices` 表取展示名）。

| 查询 | 改前（无索引） | 补索引后 | 选项缓存命中 |
|---|---:|---:|---:|
| `DISTINCT agent`（`/api/keys`） | 493ms | 133ms | **3ms** |
| `DISTINCT user_agent`（`/api/agents`） | 535ms | 114ms | **3ms** |
| `WHERE agent = ?`（Key 筛选 + COUNT） | 429ms | 0ms | 0ms |
| `DISTINCT provider`（`/api/providers`） | 189ms | 190ms | **3ms** |
| `DISTINCT (model, provider)`（`/api/models`） | 288ms | 267ms | **2ms** |
| `DISTINCT device_id`（`/api/devices`） | — | ~0ms | 2ms |

HTTP 层（Dashboard 打开时五个选项请求并发，但服务端串行执行）：

| 请求 | 改前（补索引前） | 改后首次（冷） | 改后再次（缓存） |
|---|---:|---:|---:|
| `GET /api/agents` | 569ms | 114ms | **3ms** |
| `GET /api/keys` | 514ms | 126ms | **3ms** |
| `GET /api/providers` | 182ms | 168ms | **3ms** |
| `GET /api/models` | 304ms | 261ms | **2ms** |
| `GET /api/devices` | — | 2ms | 2ms |
| **五项合计** | **≈1570ms** | **672ms** | **13ms** |

要点：

- `agent` / `user_agent` 是本次新加的索引，DISTINCT 从「全表扫描 + temp b-tree」变成「索引扫描」；`WHERE agent = ?`（Records 按 Key 筛选、Key 维度过滤）从 429ms 降到 **0ms**。
- `provider` / `(model, provider)` 一直走覆盖索引，**没有可加的索引**，所以只能靠缓存降本。
- 即使补了索引，`DISTINCT` 仍要扫完整个索引（200 万条）。选项值因此改成**进程内缓存**（`src/lib/filter-options.ts`）：只缓存原始值，归一化 / 匿名化 / Agent 派生在读时算；写入时用内存 Set 做 O(1) 判新，只有出现从未见过的值才丢掉对应维度 —— 新 agent/device 下一条记录就能出现在下拉里，不等 TTL。删除记录（同步实例清理）走全清。
- 进程首次打开 Dashboard 仍要付一次 ~670ms（之后只重扫发生变化的那一维）。要连这一次也省掉，需要一张维度值表（写入时 upsert），代价是三处写入路径 + 删除时的孤儿值清理。

## 4. 归档任务

| 操作 | 耗时 |
|---|---:|
| 首次全量回填（956 天 / 200 万行） | 4.6s（一次性） |
| 一轮增量归档（无新数据） | 1ms |
| 一轮增量归档（新增 1 天的旧数据） | 10–20ms |

默认调度：进程启动 30s 后一轮，之后每 6h 一轮；ingest 补推历史行时会立即触发（60s 去抖）。

## 5. 结论

| 场景 | 改前 | 改后 | 说明 |
|---|---:|---:|---|
| Dashboard 三项固定开销（SQL） | ~5.15s | **~190ms** | 27× |
| `/api/dashboard?range=7d`（HTTP，无缓存） | ~5.2s* | **295ms** | 17× |
| `/api/dashboard?range=7d`（HTTP，缓存命中） | ~5.2s* | **54ms** | 96× |
| `/api/dashboard?range=30d`（HTTP，无缓存） | ~5.3s* | 804ms | 6.6× |
| `/api/agents` | 569ms | 114ms（首次）/ **3ms**（缓存） | 5× |
| `/api/keys` | 514ms | 126ms（首次）/ **3ms**（缓存） | 4× |
| `/api/providers` | 182ms | 168ms（首次）/ **3ms**（缓存） | 1× / 60× |
| `/api/models` | 304ms | 261ms（首次）/ **2ms**（缓存） | 1× / 150× |
| 五个筛选项合计（Dashboard 开局） | ≈1570ms | 672ms（首次）/ **13ms**（缓存） | 2.3× / **120×** |
| `COUNT(*)`（Records 分页总数） | 24ms | 2ms | 10× |

\* 旧构建未保留，按 SQL 层合计 + 序列化估算。

剩余成本集中在 30 天窗口的维度聚合（date / date-model / model / hourly / date-agent 各扫一遍同样的 6 万行，合计 ~420ms）和 latency 的游标分位数（~220ms）。要再往下压需要：把五条维度聚合合并成一次扫描，或给 latency 存分位数直方图桶 —— 当前规模没有必要。
