// 2M 行规模下的性能对比（可复现），产出 bench/PERF-2M.md 里的 SQL 层表格。
//
// 用法：
//   SQLITE_DATABASE_PATH=/tmp/perf.db API_CACHE_TTL_MS=0 npx tsx bench/perf-compare.mts
//
// 说明：
// - 必须在库的**副本**上跑（会写 archive 表）；脚本拒绝直接指向 data/token-tracker.db
// - API_CACHE_TTL_MS=0 关掉 10s SELECT 缓存，测的是真实计算量（生产里同一查询会命中缓存）
// - 「改前」用同一份代码的等价 SQL 复现：已删除的全时段 Top Models 查询、无日期上界的聚合、
//   以及用 `NOT INDEXED` 强制全表扫描来模拟「索引还没建」的旧行为
import { initDatabase, getRawClient } from "@/lib/db";
import path from "node:path";
import { executeStatsQuery } from "@/lib/stats-query";
import { queryLatencyStats } from "@/lib/latency-query";
import { queryGlobalDaily, queryGlobalTotal, runArchivePass } from "@/lib/stats/archive";
import { loadHiddenProviderGroups } from "@/lib/provider-utils";
import { loadModelAliases } from "@/lib/auth/settings";

const dbPath = process.env.SQLITE_DATABASE_PATH ?? "";
// 路径守卫：归一化（resolve + 小写）后同时比 basename 与相对片段，
// 挡住 Windows 反斜杠与大小写变体（`data\\token-tracker.db`、`DATA/TOKEN-TRACKER.DB`）。
function looksLikeProductionDb(input: string): boolean {
  const normalized = path.resolve(input).toLowerCase().replace(/\\/g, "/");
  return (
    path.basename(normalized) === "token-tracker.db" ||
    normalized.endsWith("/data/token-tracker.db")
  );
}
if (!dbPath || looksLikeProductionDb(dbPath)) {
  console.error(
    "refusing to run: set SQLITE_DATABASE_PATH to a COPY of the database (this script writes archive tables)"
  );
  process.exit(1);
}

const tz = -480; // UTC+8
const s30 = new Date(Date.now() - 30 * 864e5).toISOString();

await initDatabase();
const client = getRawClient();
const groups = await loadHiddenProviderGroups();
const aliases = await loadModelAliases();
const filters = {
  provider: "all",
  providerFilter: null,
  model: "all",
  modelFilter: null,
  agentUaFilter: null,
  dimensionFilter: null as null,
};

// 整表读一遍进 OS page cache：前后两套查询在同样的缓存状态下比较
client.prepare("SELECT SUM(input_tokens) FROM token_records").get();

// 先把归档区回填好（副本可能是未归档的旧快照；不清空归档会拿不到真实双源耗时）
// 这一步同时把 cutoff 推到保留窗口边界，后面各节才能在稳态下测量。
await runArchivePass();

async function time(fn: () => Promise<unknown> | unknown): Promise<number> {
  const s = performance.now();
  await fn();
  return performance.now() - s;
}

function table(title: string, note = "") {
  console.log(`\n### ${title}\n`);
  if (note) console.log(`${note}\n`);
  console.log("| 查询 | 改前 | 改后 | 倍数 |");
  console.log("|---|---:|---:|---:|");
}

async function pair(
  label: string,
  beforeFn: () => Promise<unknown> | unknown,
  afterFn: () => Promise<unknown> | unknown,
  acc?: { before: number; after: number }
): Promise<void> {
  const b = await time(beforeFn);
  const a = await time(afterFn);
  if (acc) {
    acc.before += b;
    acc.after += a;
  }
  console.log(
    `| ${label} | ${b.toFixed(0)}ms | ${a.toFixed(0)}ms | ${
      a < 0.5 ? "—" : (b / Math.max(a, 0.01)).toFixed(1) + "×"
    } |`
  );
}

async function pairSame(label: string, fn: () => Promise<unknown> | unknown) {
  await pair(label, fn, fn);
}

// ---------------- 1. Dashboard ----------------
const dash = async (range: string) => {
  table(
    `Dashboard 子查询（range=${range}）`,
    "「改前」按旧实现的查询集合复现；「改后」是现在实际执行的集合。"
  );
  const acc = { before: 0, after: 0 };

  await pair(
    "全时段总量",
    () => executeStatsQuery({ groupBy: "none", range: "all", ...filters, timezoneOffsetMinutes: tz }),
    () => queryGlobalTotal(),
    acc
  );
  await pair(
    "全时段 Top Models（已删除）",
    () => executeStatsQuery({ groupBy: "model", range: "all", ...filters, limit: null, timezoneOffsetMinutes: tz }),
    () => 0,
    acc
  );
  await pair(
    "365 天热力图",
    () => executeStatsQuery({ groupBy: "date", range: "365d", granularity: "day", ...filters, timezoneOffsetMinutes: tz }),
    () => queryGlobalDaily(365, tz),
    acc
  );
  await pairSame("date（趋势）", () =>
    executeStatsQuery({ groupBy: "date", range, granularity: "day", ...filters, timezoneOffsetMinutes: tz })
  );
  await pairSame("date-model（成本/堆叠）", () =>
    executeStatsQuery({ groupBy: "date-model", range, granularity: "day", ...filters, timezoneOffsetMinutes: tz })
  );
  await pairSame("model（Top 5 Models）", () =>
    executeStatsQuery({ groupBy: "model", range, ...filters, timezoneOffsetMinutes: tz })
  );
  await pairSame("hourly（24h 分布）", () =>
    executeStatsQuery({ groupBy: "date", range, granularity: "hour", ...filters, timezoneOffsetMinutes: tz })
  );
  await pairSame("date-agent（Top 5 Agents）", () =>
    executeStatsQuery({ groupBy: "date-agent", range, granularity: "day", ...filters, timezoneOffsetMinutes: tz })
  );
  await pairSame("latency（游标 + p50）", () =>
    queryLatencyStats({
      range,
      providerFilter: null,
      modelFilter: null,
      agentUaFilter: null,
      dimensionFilter: null,
      timezoneOffsetMinutes: tz,
      groups,
      aliases,
    })
  );

  console.log(
    `| **三项主要开销合计**（总量 + Top Models + 热力图） | **${acc.before.toFixed(0)}ms** | **${acc.after.toFixed(0)}ms** | **${(
      acc.before / Math.max(acc.after, 0.01)
    ).toFixed(1)}×** |`
  );
  console.log(
    "\n> latency 行两列是同一份代码跑两次：第一列付 `loadActiveModelSet` 的一次性加载（~200ms），第二列命中 60s 缓存。"
  );
};

await dash("7d");
await dash("30d");

// ---------------- 2. Records ----------------
table("Records 明细页（30 天窗口）", "改后服务端强制 `created_at >= now-30d`，分页与 COUNT 都带这个下界。");
{
  const pageSql = (where: string) =>
    `SELECT * FROM token_records ${where} ORDER BY created_at DESC LIMIT 50 OFFSET `;

  await pair(
    "第 1 页（offset 0）",
    () => client.prepare(pageSql("") + "0").all(),
    () => client.prepare(pageSql("WHERE created_at >= ?") + "0").all(s30)
  );
  await pair(
    "第 501 页（offset 25000）",
    () => client.prepare(pageSql("") + "25000").all(),
    () => client.prepare(pageSql("WHERE created_at >= ?") + "25000").all(s30)
  );
  await pair(
    "第 1 页 + provider 筛选",
    () => client.prepare(pageSql("WHERE provider = ?") + "0").all("openai"),
    () => client.prepare(pageSql("WHERE provider = ? AND created_at >= ?") + "0").all("openai", s30)
  );
  await pair(
    "COUNT(*)（分页总数）",
    () => client.prepare("SELECT COUNT(*) c FROM token_records").get(),
    () => client.prepare("SELECT COUNT(*) c FROM token_records WHERE created_at >= ?").get(s30)
  );
}

// ---------------- 3. 筛选项 ----------------
table(
  "筛选项（DISTINCT / 维度过滤）",
  "「改前」用 `NOT INDEXED` 强制全表扫描，等价于补索引之前的执行计划。"
);
await pair(
  "DISTINCT agent（/api/keys）",
  () => client.prepare("SELECT DISTINCT agent FROM token_records NOT INDEXED").all(),
  () => client.prepare("SELECT DISTINCT agent FROM token_records").all()
);
await pair(
  "DISTINCT user_agent（/api/agents）",
  () => client.prepare("SELECT DISTINCT user_agent FROM token_records NOT INDEXED").all(),
  () => client.prepare("SELECT DISTINCT user_agent FROM token_records").all()
);
await pair(
  "WHERE agent = ?（Key 筛选 + COUNT）",
  () => client.prepare("SELECT COUNT(*) c FROM token_records NOT INDEXED WHERE agent = ?").get("no-such-key"),
  () => client.prepare("SELECT COUNT(*) c FROM token_records WHERE agent = ?").get("no-such-key")
);
await pairSame("DISTINCT provider（/api/providers）", () =>
  client.prepare("SELECT DISTINCT provider FROM token_records").all()
);
await pairSame("DISTINCT (model, provider)（/api/models）", () =>
  client.prepare("SELECT DISTINCT model, provider FROM token_records").all()
);

// ---------------- 4. 归档任务 ----------------
table("归档任务", "「改前」= 不存在这一步（开头的回填已把副本归档好，这里测的是稳态增量）。");
await pair(
  "一轮增量归档（无新数据）",
  () => 0,
  () => runArchivePass()
);

const stats = client
  .prepare(
    `SELECT (SELECT COUNT(*) FROM token_records) rows,
            (SELECT COUNT(*) FROM token_daily_total) archivedDays,
            (SELECT MIN(utc_day) FROM token_daily_total) firstDay,
            (SELECT MAX(utc_day) FROM token_daily_total) lastDay`
  )
  .get() as { rows: number; archivedDays: number; firstDay: string; lastDay: string };
console.log(
  `\n数据规模：token_records ${stats.rows} 行；token_daily_total ${stats.archivedDays} 天（${stats.firstDay} → ${stats.lastDay}）`
);
