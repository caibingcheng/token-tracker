# 数据与统计约定

> 上级文档：`AGENTS.md`。改统计口径 / 聚合 / 定价 / 归一化 / 匿名化 / 时区前必读。

## 聚合口径
- **全部记录一律计入聚合**：聚合统计不再支持按 upstream / vk 名剔除（原 Hidden Sources 功能已删除）；要排除某些记录只能删除它们，或依靠筛选（`provider`/`model`/`agent` 参数做 inclusion）。settings 表遗留的 `hidden_sources` 行代码不读不写，仅存量查阅
- 展示层所有 **Total Input** 按 `SUM(input_tokens) + SUM(cache_read)` 计算（含 cache）。
- **Uncached Input** = `SUM(input_tokens)`（不含 cache）。
- **Cached Input** = `SUM(cache_read)`（单独列示）。
- 仅单请求（逐条记录 / `/api/records`）展示区分 `Input (Uncached)` 与 `Input (Cached)`；聚合卡片与图表统一展示 Total Input 含 cache，避免重复扣减。
- `status` 列语义见下表，值集合以 `src/lib/gateway/proxy.ts` 为准（不新增状态前先与实现对齐）；估算兜底的字符口径细节见 `gateway.md` 的「写库」条目，两处必须一致：

| `status` | 触发条件 | token / cache 口径 | RecordsTable 徽标 | 计入聚合 |
|---|---|---|---|---|
| `NULL` | 2xx、解析到上游 usage 且未标记中断（流式与非流式均适用） | 全部取上游真值：`input_tokens`（不含 cache）、`cache_read`、`cache_write`、`output_tokens` | `-` | 是，真实用量 |
| `estimated` | 2xx、未解析到 usage、响应 body 已完整读完（`responseComplete`）且未标记中断；估算 `input + output > 0` | `input_tokens` 按请求 `messages` / `contents`（responses 风格 `input`）JSON 序列化估算；`output_tokens` 非流式取 assistant 文本、流式取 `StreamUsageExtractor.contentTokens`；`cache_read` / `cache_write` 恒为 0 | `Estimated` | 是，计入聚合与派生成本，但非真实用量 |
| `no_usage` | 2xx、未解析到 usage、且未进入估算分支（估算 `input + output == 0`，或响应未完整读完） | 全 0 | `No usage` | 是（不贡献数值） |
| `client_aborted` | 客户端中途断开（`cancel()` / abort 信号），且未 `responseComplete`、未 `sawTerminal` | 已解析到 usage 则写真值，否则全 0；**不进入估算** | `Client aborted` | 是 |
| `stream_interrupted` | 上游流中断 / 流式空闲超时（pump 抛错且非客户端主动断开） | 同上 | `Stream interrupted` | 是 |
| `classifier` | 命名路由 LLM 分类器决策的独立记录（`src/lib/gateway/classifier/`），分类器失败也记 | 分类器返回的 usage，失败或无 usage 时全 0；`cache_read` / `cache_write` 恒为 0 | `Classifier` | 是，计入成本 |

表外三条必须记住的：

- `estimated` 与 `no_usage` 的分流条件是「估算 `input + output` 是否 > 0」，不是「流式 vs 非流式」——两种都可能落到任一状态。
- `client_aborted` / `stream_interrupted` 永不进入估算分支：估算的 output 可能缺尾部，残缺值写进统计比 `no_usage` 更差。已收到协议终止事件（`[DONE]` / `response.completed` / `message_stop`）或非流式读完后的客户端断开不算中断；Gemini 流无终止事件，仍可能误标 `client_aborted`。
- `classifier` 行同时是一条真实记录：`model` = 分类器真实名，`request_model` = 虚拟名。

聚合不因 status 剔除任何行。

## Dashboard 视图
- **筛选作用范围**：Agent / Provider / Model / Device / Key 五个下拉只影响 **Today / Yesterday 与 Trends**（daily、Top 5 Models/Providers/Agents、hourly、延迟统计）—— 这些区块的时间范围恒 ≤ 30 天，全部来自 raw 明细。**Total Summary 与 Usage Heatmap 不受筛选影响**（恒为全量），因为全时段数据来自归档区（日粒度、无维度），筛选时无法参与；两处 UI 已标注「· all time, ignores filters」（`StatsCards` / `UsageHeatmap`，移动端 `MobileSummary` 的 total 卡片带 `· all time`）
- **多维筛选**（`src/components/MultiSelect.tsx`，Dashboard 与 Records 共用）：Agent / Provider / Model / Device / Key 五个下拉支持搜索、复选、Select all（作用于当前搜索结果）、Clear；空选 = 不筛选（等价旧 `all`）。选中值以**重复 query 参数**传递（`?agent=a&agent=b`），服务端 `parseFilterValues()`（`src/lib/filter-params.ts`）过滤空串与 `all` 并去重；每个维度按**去重前**的原始参数计数，值数 ≤100、单值 ≤128 字符，单值链接向后兼容。超限或任一名未命中均 →400，后者在错误信息中列出该维度未命中的名字。解析→SQL 条件：Provider/Model 由 `resolveProviderFilters` / `resolveNormalizedModelFilters`（带手动 model aliases，与 `/api/records` 一致）逐名解析取并集；Agent 由 `resolveAgentUserAgentsMulti` 取 UA 并集，多选时 `unknown` 与具体 agent 可同时命中（`buildAgentUaWhereClause` 生成 `OR(user_agent IS NULL, user_agent IN (...))`）；Device / Key 由 `resolveDimensionFilter()`（`src/lib/dimension-filter.ts`）解析 —— `?device=` 是设备展示名（`devices.name`，空则 fingerprint 前 8 位）反找 `device_id` 取并集，`?vk=` 是 `token_records.agent` 列（vk 名）精确匹配，同步推送来源带 `remote/{instance}/` 前缀；两者最终落到 `buildWhereClause` 第 6 参数 `dimensionFilter`
- **选项值缓存**（`src/lib/filter-options.ts` + `dimension-filter.ts`）：「记录里出现过哪些 provider / model / agent / vk / device」这类 DISTINCT 在全表/全索引扫描下要 100–270ms（200 万行），Dashboard 开局要拿五份，服务端串行执行合计约 0.6s。现在五个端点共用一份进程内缓存，**首次扫描后命中 ~2–3ms**。语义：
  - 只缓存**原始值**（provider 名、`(model, provider)` 对、原始 UA、vk 名、device 行），归一化 / 匿名化 / Agent 派生都在读时算 → 改 model_aliases / hidden_providers / agent_aliases **不需要失效缓存**
  - 写入路径（`proxy-deps.onUsage`、`ingest/watermark`、`device/report`）插入后调 `noteRecordValues()` / `noteRecordDevice()`，用内存 Set 做 O(1) 判新：只有出现从未见过的值才丢掉对应维度 —— **新 agent/device 下一条记录就出现在下拉里**，不等 TTL
  - 删除记录（`DELETE /api/admin/sync-instances/{uid}?deleteRecords=1`）无法逐值判断 → `invalidateFilterOptionCaches()` 全清；设备改名/删除 → `invalidateDeviceOptionsCache()`
  - 10 分钟 TTL 只是兜底（防泄漏 / 极端情况下漏失效），不是新鲜度策略
  - `resolveDimensionFilter()`（带 device/vk 参数的请求）复用同一份缓存，不再每次请求重扫
- `src/components/UsageHeatmap.tsx`：头部 GitHub 风格 365 天使用热力图，按 input + output tokens 分档着色，移动端横向滚动。
- `src/components/DailyUsageChart.tsx`：N 日使用趋势 + “Last N Days” 汇总卡片，其中第 5 张卡片展示 24 小时平均分布直方图（纯 CSS 柱）。Token 卡片内三个同构子板块（**Top 5 Agents / Top 5 Providers / Top 5 Models**，按此顺序）：每日堆叠柱 + 每实体一条 cache ratio 虚线（右轴）+ 明细表，三块共用 `syncId="daily"`，点击任意图表日期三块联动
- `src/components/StatsCards.tsx` / `TodayOverview.tsx` / `TopModelsCards.tsx`：其余统计卡片。
- `src/components/DailyUsageChart.tsx`（Speed section，`SpeedTable`）：延迟统计消费层，`/api/dashboard` 响应的 `latency` 字段（byModel + daily）驱动。

## 全时段聚合与归档区（`src/lib/stats/archive.ts`）

> 2M 行规模下，Dashboard 曾经每次打开都把两条「全表聚合」跑一遍（45 天窗口早期实测：全时段总量 710ms、全时段 Top Models 3.5s、365 天热力图 1.0s；`bench/PERF-2M.md` 的 657ms / 3442ms / 1053ms 属另一轮不同副本的测量），且都在唯一的事件循环上同步执行，会卡住网关。现在改为「归档区 + raw 窗口」双源。

- **口径收缩**：Total Summary **不再有全时段成本与全时段 Top Models**（那两者需要 per-model 全时段聚合，是最贵的一条查询）。成本与 Top Models 只在 Trends（range ≤30d）里按区间展示
- **数据源矩阵**：Total Summary = `token_daily_total`（`utc_day < cutoff`）+ raw（`created_at >= cutoff`）；Heatmap = 同上两段按日输出；Today / Trends / hourly / 延迟 / Records = 纯 raw（均 ≤30 天）
- **时间对齐**（不要改坏的三条）：
  - Total 是总量，不按日分桶，只需切分点落在 **UTC 日边界**，不会错位
  - `cutoff` 是 **exclusive**：`utc_day < cutoff` 归归档区、`>= cutoff` 归 raw，两边不重不漏
  - Heatmap 归档段键是 **UTC 日**，raw 段键是**浏览器本地日**；两段日集合按 cutoff 天然不相交。唯一差异：30 天以前的热力图格子日界按 UTC（偏差 ≤8 小时，365 天图上不可见），30 天内必须走 raw 才能与 Trends 点选联动对齐
- **保留天数**：settings `archive_retention_days`（默认 45，**下限 31**）。下限的来源：hourly 图与延迟统计（range 上限 30d）只能来自原始明细，日聚合给不出小时分布也算不出 p50 —— 窗口一短这两块就会缺数据。调大保留天数（cutoff 提前）时，窗口内的归档行会在**跑完一轮**之后被 trim（= 删掉 `utc_day >= cutoff` 的归档行；trim 在 cutoff 写入之后，见下条）、回退为 raw 提供（raw 不删，不会丢数）。**调到超过最早数据年龄就等于 unarchive**（cutoff 落到最早数据之前，归档行全被裁掉，再调回来自动按窗口出口带重建），代价是全表聚合全面回归（2M 行实测：全时段总量 710ms、全时段 Top Models 3.4s、365 天热力图 1.0s，且都在唯一事件循环上同步跑）——Archive panel 的提示文案已写明，别把它当免费操作
- **归档一轮（`runArchivePass`）**：① 找候选天（`id > archive_last_seen_id` 且 `created_at < cutoff` 的天 + `archive_dirty` 里的天 + **窗口出口带** `[上一个 cutoff, 新 cutoff)` 内的天）→ ② 逐天重建（**一天一事务**：DELETE + INSERT + 读回校验，天与天之间 `setImmediate` 让出事件循环）→ ③ **全部成功**才把 cutoff 推到保留窗口边界，**有失败**则退到「最早失败的那一天」（之前的天都已重建成功，允许回退）→ ④ 清理 `>= nextCutoff` 的归档行（`token_daily_total` 与 `archive_days` 两张表同界删除）→ ⑤ 推进 id 水位，最后 `invalidateQueryCache()`。首次全量回填 2M 行/956 天实测 4.6s，之后每轮 1ms 量级
- **trim 必须在 cutoff 写入之后（别改回去）**：查询侧严格按 `utc_day < cutoff` 读归档段，`>= cutoff` 的残留行本来就不可见，所以晚删不会双算。反过来「先 trim 后写 cutoff」会留一个窗口：进程在两者之间被杀时，`[新 cutoff, 旧 cutoff)` 既不在归档段（行已删）也不在 raw 段（`created_at >= cutoff` 排除），若期间又把保留天数改回原值，那几天再无任何通道能发现（band 条件不成立、id 早于水位、不在 `archive_dirty`）—— 整天级**永久**少计。删除下界用 `nextCutoff`（有失败时它才是生效边界），否则回退会留下 `[nextCutoff, cutoffDay)` 的不可见垃圾行。不变量用例：`archive.test.ts` 的「归档表不残留 >= cutoff 的行」（成功路径）与「校验失败回退」（回退路径 —— 后者用触发器把某天读回校验打挂，trim 下界若误用 `cutoffDay` 即红）
- **窗口出口带为什么必需**：cutoff 每天前移一天，刚退出窗口那天的行 `id` 全部早于水位、`created_at` 又不再满足新的 `< cutoff` 条件 —— 单靠 id 水位永远看不见它，不按时间带单独捞出来就会**每过一天漏一天**的全时段统计（回归用例：`archive.test.ts` 的「保留窗口前移」）。
- **空天 / 整日删除**：重建时若该天 raw 行数为 0 —— `archive_days.purged=1`（raw 已被策略清理）→ 保留归档行；否则（数据被删干净 / 本来就没数据）→ **同时删掉归档行**，否则删了记录归档区还会永久多算。
- **校验即成功**：单天重建后读回落库行，与重新从 raw 聚合的结果逐字段比对；不一致抛错回滚，`archive_days` 不写、cutoff 不前进，下一轮重试。**cutoff 只在校验通过后才推进**（失败回退到最早失败的那一天，见上条）
- **迟到数据**：sync ingest 在 `epoch` 不一致时会把水位重置为 0 重推历史，B 端停机超过保留窗口后补推、或 A 端从备份恢复，都会把记录插进 cutoff 之前的旧天。id 水位能发现它们，那一轮整日重建（DELETE + INSERT，不是累加，避免重复计数）。**触发时机**：ingest 写入后如果本批最早的 `created_at` 落在 cutoff 之前，调 `requestArchivePass()`（60s 去抖、不阻塞响应）立刻跑一轮；否则等调度（默认 6h）。因此迟到的旧记录在 Total Summary 里最晚一个调度周期可见（补推场景基本是秒级）
- **UPDATE / DELETE 类改动**：`id` 不变，水位发现不了 → 必须显式标脏（`archive_dirty`）。当前有两处：① 删设备把 `device_id` 置 NULL（归档表无 device 维度，暂不影响）；② `DELETE /api/admin/sync-instances/{uid}?deleteRecords=1` 删远程记录（已实现：删前查出 cutoff 之前受影响的天 → 删后标脏 → 立即重建，否则归档区会永久多算已删数据）
- **`created_at` 格式前提**：归档与所有聚合都用**字符串区间比较**（`created_at >= ?`）与 `substr(created_at, 1, 10)` 归 UTC 日，所以 `created_at` 必须是 ISO Z。本机写入由 `$defaultFn`/SQLite default 保证；sync ingest 在 `validateIngestPayload()` 里把对端时间 **`new Date(x).toISOString()` 归一化**（非法时间直接丢该条），不要再改成“只校验 `Date.parse` 通过” —— 否则一个非 ISO 形态（`2026/01/02 …`、带偏移）会被静默错桶、`strftime` 还会返回 NULL
- **将来删 raw 明细的前提（prune 未实现）**：`archive_days.purged` 列已建但**当前无任何代码写 1**，`rebuildDay` 的 `purged=1 → 保留归档行` 分支是空跑的、注释里的「迟到数据累加 upsert」也尚未实现 —— 真删 raw 后只要有一条迟到记录落进已清理的天，整日重建会把那天历史抹成只剩这一条。要做得先满足：① 先导出可恢复备份（归档表是日聚合，**合并不回原表**）；② `archive_days.purged=1` 打标，这些天的迟到数据改走**累加式 upsert**（否则整日重建会把历史抹成只剩那条迟到记录）；③ 补一张 `model_catalog(model, provider, first_seen, last_seen)` 小表 —— 归档表无维度，删 raw 后 Model Prices 的「全历史可发现、可补价」会退化成只剩窗口内；④ Records 页日期选择器已由 30 天窗口天然限制；⑤ 另做 `VACUUM INTO`（原地 VACUUM 会长时间锁库）；⑥ trim（`>= nextCutoff` 的两条 DELETE）必须排除 `purged = 1` 的天 —— 那些天的归档行是唯一数据源，被裁掉不会重建
- **调度**：`archive-scheduler.ts`，进程启动 30s 后跑一轮，之后每 `ARCHIVE_INTERVAL_MS`（默认 6h）一轮；`ARCHIVE_DISABLED=1` 关闭；admin `POST /api/admin/archive` 手动触发

## Records 明细窗口（`src/lib/records-window.ts`）
- `/api/records` 恒带 `created_at >= now - 30d` 下界（与 Dashboard range 上限一致），`COUNT(*)` 同下界；更早的明细不返回（将来 raw 按窗口滚动清理时行为不变）。分页器上标注「last 30 days」

## 聚合的索引选择
- `buildWhereClause` 在有日期下界时额外加一个**远未来上界**（`created_at < '9999-12-31'`，不会排除任何真实行）。原因：只有下界时 SQLite 对 `group by provider, model` 会选覆盖索引 `idx_provider_model_created_at` 做**全索引扫描**（45 天窗口实测 428ms，冷缓存 31s）；补上界后改走 `created_at` 范围扫描（96ms）。新增聚合查询时如果同样只有下界，记得沿用这个模式

## 延迟统计（`src/lib/latency-query.ts`）
- **数据源**：`token_records.latency_ms`（全部请求）+ `ttft_ms`（仅流式，非流式 NULL）；范围跟随 Dashboard dailyRange，日期过滤 sargable（`localDateKeyToUtcStartISO` 直比较，复用 stats-query 的 `buildWhereClause`）
- **byModel**：按归一化 model × provider 分组，输出 count / streamCount / avgTtftMs / p50TtftMs（仅流式行）/ avgLatencyMs（全部行）/ outputTokensPerSec（仅流式且 latency > ttft 的行，防除零）；**只保留 active model**（当前启用 upstream 非通配 enabled_models 并集，`loadActiveModelSet()` 与 model_prices 的 active 判定同源，已删除 model 不显示）；按 p50 升序排（快者在前，无样本排最后）
- **daily**：按浏览器时区日期分组（`aggregateLatencyDaily`），全量历史不过滤 active；无流式样本的日期不产出行
- **p50 口径**：`percentile()` 线性插值；avg/p50 四舍五入为整数 ms，tok/s 保留 1 位小数
- **展示**：Speed 对比表并入 Trends 区块（桌面 table + `md:hidden` 卡片）+ Daily p50 TTFT 折线图（recharts LineChart，与其余 Daily 图表共用 `syncId="daily"` 联动、点击选中日期；无流式样本日期断线，整区间无流式数据不渲染）；RecordsTable 单条记录显示 TTFT + Latency 独立两列（`formatLatencyMs` 统一 `xxxms` 格式，无值显示 `-`）
- **Records 页宽度**：内容区全宽（`w-full`，不再 `max-w-7xl` 居中），10 列 + 侧栏收起时铺满屏幕
- **Records Tokens 列**（id `tokens`，口径同 LiteLLM/Langfuse 单列）：单元格 `in / out · xx% cached`，`in = input_tokens + cache_read`（Total Input 口径）、`xx% = cache_read / in`（in 为 0 不显示括号段），数值跟随 123 / K/M/B 全局格式；hover title 展开明细（Prompt 合计 + uncached + cached + Cache rate 一位小数 + Output，均千分位，`cache_write > 0` 时多一行 Cache write；`endpoint_kind` 为 `embeddings` / `rerank` 的行不列 Output——这两类端点 usage 结构上就没有 output，单元格只显示 `in · xx% cached`，移动端卡片同样不渲染 Out 格）；移动端卡片点开明细后展示同一套数值（无 hover）。原 `Input (Uncached)` / `Input (Cached)` / `Output` 三列已合并，存量 `records_columns` 里的 `input`/`cacheRead`/`output` id 读取时归一到 `tokens`
- **Records Model 列**：只显示原始名（`model` 列 = 发往 upstream 的真实名），hover title 才显示 `Manual: <归一化展示名>`（仅与原始名不同时）+ `Raw: <原始名>` + `Requested: <客户端原始请求名>`（仅与原始名不同时）；移动端卡片同规则：卡片上只显示原始名，`Manual` / `Requested` 进展开明细（移动端无 hover）
- **Records 列可见性**：`src/lib/records-columns.ts` 定义 10 列（id/label）与默认全显示，用户选择的可见列 id 存 settings `records_columns`（Records 页 Columns 下拉切换，即时 PUT，失败回退上一次值）；**只存集合不存顺序**（展示顺序恒按定义序，无拖拽），至少保留一列（前端禁用最后一个勾选框 + 服务端拒绝空数组）；桌面 table 与 `md:hidden` 卡片同源过滤，未显示列仍由 API 返回（不做响应裁剪）
- **Audit 列可见性**：同一套机制（`src/lib/audit-columns.ts` 7 列 + settings `audit_columns` + `ColumnPicker` 共享组件），Audit 页筛选/分页/列选交互与 Records 一致：Action 多选筛选（共享 `MultiSelect`，与 Dashboard/Records 同一组件与样式，空选 = All；选项来自 `/api/admin/audit-logs` 返回的 `actions` 去重列表；多值以重复 query 参数提交，后端 `inArray`）、Rows 20/50/100/200、分页器卡内（first/prev/页码输入/next/last）；无自动刷新（审计日志低频）
- **注意**：TTFT = 首个 SSE chunk 到达时间，个别上游先推空 chunk 会略微低估真实首 token 时间，对比用途足够

## Provider 匿名化
- **数据源**：settings 表 `hidden_providers`（admin panel Display tab 编辑，唯一来源，未保存 → 空；无 env fallback，与 model_aliases 语义一致）
- **唯一 async 入口**：`loadHiddenProviderGroups()`（settings 单一来源）；纯函数一律接收 `groups` 参数显式传参（`anonymizeProvider` / `resolveProviderFilter` / `deanonymizeProvider` / `parseHiddenProviderGroups`），不直接读 env
- **分组语法**：分号分组的通配匹配，如 `CustomA:vendor*`；被隐藏的 provider 在 UI 显示为 "Provider A", "Provider B"... 或自定义名称
- **Provider 维度归并**：同一组内多个真实 provider 在 Provider 维度统计中合并为一行（Top Providers、每日堆叠图、Speed/latency 表），由 `providerGroupKey()` 计算聚合键；组名同时作为 `ProviderStat.provider` 与 `ProviderStat.providerName`，保证前端堆叠图跨日 series 连续；Model 维度仍按归一化 model 名独立聚合，不受影响
- **缓存失效**：`setHiddenProvidersSetting` 写入时调用 `invalidateModelCache()` 清空 `normalizeModel` 的 `rawToCanonical`，面板改分组后立即生效
- **相关文件**：`src/lib/provider-utils.ts`（`providerGroupKey`、`anonymizeProvider`、`resolveProviderFilter`）、`src/lib/model-registry.ts`（`isProviderHidden`）

## 官方价参考（`model_prices` + models.dev）

- **语义**：价格 = 官方价参考（非真实账单），**查询时计算**（record 不存价格/cost），`src/lib/pricing.ts` 的 `loadPriceMap()` 读全表（cache 价 NULL 回退 input_price，内存缓存）
- **定价键**：一律按真实 model 名（`model_prices.model` = 发往 upstream 的真实名）；归一化 alias 仅作展示层 roll up 分组键；虚拟名（`request_model`）仅追溯，不参与定价
- **成本链路**：`stats-query.ts` 在 model/date-model 分组输出行上按真实名附加 `cost`（`computeModelCost`，未定价 → 全 0）→ 归一化聚合时随行合并（`mergeAggregatedCosts`）；未定价 model 成本为 0，补价后历史立即重算。`date-agent` 分组**不附加 cost**（原因见「Agent 维度派生」的 Agent 维度无 cost 条）
- **Price Simulation**（`src/lib/price-simulation.ts`，纯逻辑 + `simulatePricing`）：只试算不写库；数据范围独立于 dashboard 过滤（弹窗内 Agent/Provider/Model 自行拉 `/api/dashboard?range=30d`，打开时仅同步 Dashboard 中恰好单选的 Agent/Provider/Model，多选或未选的维度回退 `all`（弹窗内筛选仍为单选））；调整 cache rate 时 **Total Input 不变**，只在 cached / uncached 之间重分配（cacheWrite / output 不受影响），缺省跟随各区间实际 `cache_read / total_input`；单价可手改（空/非法/负值回退官方价）；展示层 Cache rate = `cache_read / total_input`
- **写接口**：`/api/admin/model-prices` PUT/DELETE、select、auto-fill、aliases 均须 `withSkipCache()` + `invalidatePriceCache()`（pricing.ts 内存缓存）；价格变更后 Dashboard 立即反映
- **models.dev 集成**（`src/lib/models-dev/`，纯逻辑可单测）：**双数据源** —— `https://models.dev/api.json`（USD/1M）+ GitHub LiteLLM `model_prices_and_context_window.json`（raw.githubusercontent 主源，jsDelivr CDN 回退；per-token → ×1e6 换算 USD/1M，`sample_spec` 剔除、`litellm_provider` 空/非字符串跳过、无 token 价条目保留为无价条目、batch/reasoning 细分价不取）；两源各自解析器统一输出 `ModelsDevData`，下游零感知；本地快照 `data/models-dev-cache.json`（`{fetchedAt, source, data}`），**单一当前快照语义**（文件 + 内存缓存不拆分，谁最后成功谁是当前快照；旧文件缺 `source` 字段回退 `"models.dev"` 零迁移），**懒刷新 7 天 TTL**（访问时超期则本次用旧快照、后台异步拉新）+ `POST /api/admin/models-dev/refresh` 强制刷新 + `POST /api/admin/models-dev/upload` 手动上传（`uploadSnapshot` 内存缓存 + 落盘立即生效；`sanitizeModelsDevData` 仅上传路径严格校验，非法条目丢弃）；拉取失败静默回退旧快照；**数值信任链兜底**：`isFiniteNonNegative`（有限非负）守卫贯穿 `toCandidate` 与 select 落库，所有快照来源（网络/手工文件/上传）的负数/NaN 价格均回退 0/null，防成本计算污染；**in-flight 竞态对策**：`runRefresh` 同源复用 promise、异源等待 settle 后串行发起（写盘顺序 = 发起顺序，无乱序覆盖）
- **匹配管线**（`match.ts`）：精确 → 归一化（小写去 `-_.`）→ 日期变体剥离（`-\d{8}$`）；多 provider 冲突按内置原厂优先级表自动预选（anthropic > openai > google > deepseek > ...），**有价候选（hasCost）恒优先于无价候选**（冲突判定与排序均纳入 hasCost，价格相同但 hasCost 不同也算冲突），同级内价格相同不视为冲突，全部候选供 Price Picker Modal 切换。候选集 = 名字命中的条目，**不含同系列不同名**；需要非匹配条目时用 Price Picker 搜索（`searchModelsDevModel`：model id / provider 名归一化子串匹配，上限 50）——搜索选中落库后与自动匹配完全等价（`source='models.dev'` + modelsDevId，hasUpdate/removed 检测照常）
- **自动填充**（`auto-fill.ts`）：双模式契约——**fill 模式**（缺省）只填空行、永不覆盖已有价格；**force 模式**（`overwrite:true` + `isManual` 保护集）覆盖所有非 manual 已定价行（结果 `updated` 计数），**无价条目（见下行）不覆盖、计入 `unmatched`**；`source='manual'` 的行永不被任何自动流程触碰；触发点：upstream 保存 enabled_models 后（best-effort，只填空）+ auto-fill API 批量填充（`{mode:"fill"|"force"}`）
- **已知限制**（litellm 源）：embedding 模型仅 input 价 → output=0；jsDelivr 缓存滞后 / 超 20MB 拒载（litellm JSON 现约 2-3MB 安全）；litellm 候选搜索噪声（bedrock/azure 变体多，由匹配管线 & Price Picker 消解）
- **徽标判定**（`src/lib/model-prices-service.ts`）：**行集** = 全部启用 upstream 非通配 `enabled_models` ∪ 已定价 model ∪ 本机记录 ∪ 推送记录出现过的 model（本机 = `remote_instance_uid` NULL 且 provider 非 `remote/` 前缀，与推送严格互补；全历史可发现、可补价，默认可见性仍由 active ∪ 近 30 天流量决定）；`active`（在任一 enabled_models）/`inactive`（已定价且无任何在用来源且 30 天无流量，价格保留供历史）；`待确认`（未定价且多候选价格不一致）/`未匹配`（未定价无候选）；`有更新`（同源快照同 id 价格不同，带 diff）/`已下架`（同源快照无该 id）/`0 价待确认`（zeroNoPrice：同源快照条目无官方价且已存价含 0，早期 force 覆盖遗留，UI 静态警示徽标，无 action）——**跨源不比较**：快照源（models.dev/github）与价格行来源不一致时一律不判定有更新/已下架（两源 provider/model 命名体系不同，跨源比较必然误报）；**无价条目不列下架**（快照 id 仍在但 cost 缺失，litellm/models.dev 均保留此类条目）；**无价条目不写价**：只有快照条目同时提供 input 与 output 官方价才参与自动写库 / 建议徽标 / accept（谓词 `hasPriceData`，`src/lib/models-dev/match.ts`，显式 0 算有价，只提供其中一个字段 = 无价），无价候选统一计入 `unmatched`；**排序**：`inactive || removed` 行统一排到行集末尾（组内按 model 名 A→Z，桌面表格与移动卡片同序），红 removed 行不额外隐藏（可见性仍由 active ∪ recentActivity 决定；同时为 inactive 的行仍默认隐藏）；行含 `sourceProvider`（自动来源的 provider 显示名，快照缺失回退 providerId；manual 为 null），表格徽标显示 `{models.dev|LiteLLM} · {providerName}`

## Agent 维度派生（Dashboard Agent = 客户端工具名）

- **语义**：`token_records.agent` 列 = **来源 key 名**（本地 vk 名 / 远程 `remote/{instance}/{vk名}`），继续承担同步协议与 ingest 改写（零改动）；Dashboard 的 **Agent 维度显示客户端工具名**（claude-code、opencode 等），由 `user_agent` 列**查询时派生**（不回填、不改历史数据），Records 表 Agent（派生）+ Key（`agent` 列原值）双列展示，另带 Session 列（`session_id`：客户端 header 原值，未携带时回退网关会话指纹；无筛选）
- **解析规则**（`src/lib/agent-utils.ts`，纯逻辑可单测）：UA 首段 token（第一个 `/` 前，lowercase）→ 手动 `agent_aliases` 精确匹配（大小写不敏感）→ 内置 `BUILTIN_AGENT_MAP`（claude-cli→claude-code、codex_cli_rs/codex→codex、geminicli→gemini-cli、aider→aider、cursor-agent→cursor 等）→ 未命中回退 token 本身；null/空 UA → `unknown`（筛选 UI 显示 `(unknown)`）
- **注册新 agent 工具**：无需改代码——在 Display pane 的 Agent Display Names 添加 {name, aliases[]} 即可（多 UA token 可映射同一工具名），写入 `setAgentAliasesSetting` 主动 `invalidateQueryCache()` 立即生效
- **过滤器**：Dashboard/Records 的 `agent` 参数是**派生工具名**，支持重复 query 参数；服务端由 `resolveAgentUserAgentsMulti` 逐名反找并取 UA 并集（空值、上限与 400 语义见上文「多维筛选」）。具体 agent 走 `user_agent IN (...)`，`unknown` 走 `user_agent IS NULL`，二者同选时由 `buildAgentUaWhereClause` 合成 OR。`/api/cli` 不支持维度过滤（`agent`/`provider`/`range` 一律忽略，不解析、不报 400）。`buildWhereClause` 的第 4 参数即此 UA 过滤（类型 `AgentUaFilter`）
- **注意**：反找需 `selectDistinct(user_agent)` 全表扫描（无索引）；个人规模（日均约 1000 行）+ 10s 查询缓存可接受。远程记录（vk=-1）按自身 UA 派生，与本地同名工具合并为一个 agent；instance 区分仍靠 provider 的 `remote/{instance}/` 前缀
- **趋势图 Agent 维度**（Top 5 Agents）：`stats-query` 的 `groupBy: "date-agent"` 只按 (日期, `user_agent`) 分组（SQL 层不派生名字），`aggregateAgents()`（`src/lib/agent-stats.ts`）再按派生名合并；`/api/dashboard` 的 `dailyAgents` **按日期分桶不截断**（图里 Others 层依赖每日全量），`topAgents` 按区间总计 `totalInput` 降序截断 Top 5；两者与其它 daily 查询同享 provider/model/agent 多维筛选。UA 为 NULL/空串/纯空白的记录按解析规则归为 `unknown` 行，会出现在图中与表中
- **Agent 维度无 cost**：`date-agent` 分组不携 model 信息，无法按真实名定价，因此图表与表格都没有 cost 列（详见「官方价参考」的成本链路）；要看 agent 成本用顶部 Agent 筛选 + Daily Cost 卡片

## Model 归一化
- **文件**：`src/lib/model-registry.ts`（纯归一化模块，不加载任何文件；`src/lib/model-utils.ts` 仅做薄封装）
- **数据源**：settings 表 `model_aliases`（Display pane 编辑）→ `loadModelAliases()`（与 `loadHiddenProviderGroups()` 同模式，调用方先 await 再注入）；**MODEL_REGISTRY_PATH / model-registry.json 已废弃删除**
- **规则**（按优先级依次匹配）：1. 精确匹配规则 `name` → 2. 精确匹配 `aliases` 中的 `provider/model` 别名 → 3. 若 provider 被 hidden_providers 隐藏，只按 `model` 部分匹配 → 4. 精确匹配 `model` 别名 → 5. 未命中保持原始名称
- **缓存失效**：`setModelAliasesSetting` / `setHiddenProvidersSetting` 写入时调 `invalidateModelCache()` 清空 `rawToCanonical` + `invalidateQueryCache()`
- **用途**：Dashboard Top 5 按归一化后的 model 名称聚合

## 查询缓存

- 项目在 **SQLite 驱动层**使用 `lru-cache` 实现了 SELECT 结果缓存，由 `src/lib/db/cache.ts` 管理。
- 通过 `wrapDatabaseClient()` 包装 `better-sqlite3` 的 `prepare` 方法，对 `select`/`pragma`/`with` 语句自动缓存，对其他语句（INSERT/UPDATE/DELETE）自动清空缓存。
- 默认 TTL 10 秒（`API_CACHE_TTL_MS`），时间参数按 10 秒桶取整作为缓存 key，保证同一窗口内查询共享缓存。
- 网关写库（`proxy-deps.ts` 的 `onUsage`/`onComplete`）包进 `withSkipCache()`，INSERT 后自动清缓存，Dashboard 即时可见新数据。

## 时区

- Dashboard 的所有日期/时间分组与显示均按**浏览器时区**对齐。
- `Dashboard.tsx` 通过 `new Date().getTimezoneOffset()` 获取客户端偏移分钟数，并通过 `tzOffset` 查询参数传递给 `/api/dashboard`。
- 服务端使用 `src/lib/timezone-utils.ts` 中的助手函数将 UTC 的 `created_at` 转换为本地日期/小时进行分组和过滤。
- `/api/cli` 的 `today` 走同一套 `tzOffset` 语义（严格十进制整数，缺省 0 = UTC），日界分组与 `/api/dashboard` 的 `today` 完全一致（同一 `timezoneOffsetMinutes` + `2d` 窗口）；两者数值相等由 `src/routes/api/cli/route.test.ts` 的对比用例锁定。
