// 全时段聚合的归档区（`token_daily_total`）：
//
// 全时段只需要两种聚合 —— 总量（Total Summary）与按 UTC 日总量（Heatmap 的归档段）。
// 两者都不需要 provider/model/agent 维度（筛选只作用于 Today + Trends，见
// docs/agents/data-conventions.md「筛选作用范围」），所以一天只有一行。
//
// 归档语义：覆盖 `[最早数据日, cutoff)` 的 UTC 日，`cutoff` 之前的天由归档表提供、
// 之后的天由 raw 明细提供，任何查询都按 `utc_day < cutoff` 二选一，不重叠、不遗漏。
// cutoff 只在校验通过后才推进（失败可回退到最早失败的那一天，见 runArchivePass）。
//
// 归档表是 raw 的推导物：raw 明细永不在这里删除（是否清理是独立策略），
// 任何一天都能按 raw 重建，因此校验失败可以整天丢弃重来。
import { getRawClient, initDatabase } from "@/lib/db";
import { migrateArchiveTables } from "@/lib/db/migrate";
import { getSetting, setSetting } from "@/lib/auth/settings";
import { invalidateQueryCache } from "@/lib/db/cache";
import {
  computeRangeStartDateKey,
  localDateKeyToUtcStartISO,
} from "@/lib/timezone-utils";
import { toNum } from "@/lib/number-utils";

export const DEFAULT_RETENTION_DAYS = 45;
// 保留天数下限：Dashboard 的 hourly 图与 latency 表（range 上限 30d）只能来自原始行，
// 归档区只有日粒度。cutoff 一旦贴近 30 天，时区边界那一天就会掉进归档区导致两张图缺数据。
export const MIN_RETENTION_DAYS = 31;

const SETTING_RETENTION = "archive_retention_days";
const SETTING_CUTOFF = "archive_cutoff_day";
const SETTING_LAST_SEEN_ID = "archive_last_seen_id";

// 显式上界：把 `created_at >= ?` 变成区间谓词，让 SQLite 选 created_at 索引
// （只有下界时它会对聚合查询选覆盖索引做全索引扫描，冷缓存下可差 100 倍）。
const FAR_FUTURE_ISO = "9999-12-31";

export interface ArchiveDayRow {
  group: string;
  totalInput: number;
  totalInputCached: number;
  totalInputUncached: number;
  totalOutput: number;
  totalCacheWrite: number;
  count: number;
}

export interface ArchivePassResult {
  skipped: boolean;
  cutoffDay: string | null;
  rebuiltDays: number;
  failedDays: number;
  trimmedDays: number;
  scannedNewRows: boolean;
}

// ---- 日期工具（YYYY-MM-DD，UTC 日）----

export function shiftDayKey(day: string, delta: number): string {
  const base = new Date(`${day}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + delta);
  return base.toISOString().slice(0, 10);
}

function minDayKey(a: string, b: string): string {
  return a <= b ? a : b;
}

export function dayKeyToUtcStart(day: string): string {
  return `${day}T00:00:00.000Z`;
}

function utcDayOf(iso: string): string {
  return iso.slice(0, 10);
}

// ---- settings ----

export async function getArchiveRetentionDays(): Promise<number> {
  const raw = await getSetting(SETTING_RETENTION);
  const days = raw === null ? NaN : parseInt(raw, 10);
  if (!Number.isFinite(days)) return DEFAULT_RETENTION_DAYS;
  return Math.max(MIN_RETENTION_DAYS, days);
}

export async function setArchiveRetentionDays(days: number): Promise<number> {
  const normalized = Math.max(MIN_RETENTION_DAYS, Math.floor(days));
  await setSetting(SETTING_RETENTION, String(normalized));
  return normalized;
}

/** 已校验通过的归档上界（exclusive）：`utc_day < cutoff` 由归档表提供。null = 尚未归档。 */
export async function getArchiveCutoffDay(): Promise<string | null> {
  return getSetting(SETTING_CUTOFF);
}

// ---- 单天重建 + 校验 ----

interface DayAggregate {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  request_count: number;
  max_id: number;
}

function aggregateRawDay(client: any, day: string): DayAggregate {
  const start = dayKeyToUtcStart(day);
  const end = dayKeyToUtcStart(shiftDayKey(day, 1));
  const row = client
    .prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) input,
              COALESCE(SUM(cache_read), 0) cache_read,
              COALESCE(SUM(cache_write), 0) cache_write,
              COALESCE(SUM(output_tokens), 0) output,
              COUNT(*) request_count,
              COALESCE(MAX(id), 0) max_id
         FROM token_records
        WHERE created_at >= ? AND created_at < ?`
    )
    .get(start, end) as DayAggregate;
  return row;
}

function readArchivedDay(client: any, day: string): DayAggregate | null {
  const row = client
    .prepare(
      `SELECT input, cache_read, cache_write, output, request_count
         FROM token_daily_total WHERE utc_day = ?`
    )
    .get(day) as Omit<DayAggregate, "max_id"> | undefined;
  if (!row) return null;
  return { ...row, max_id: 0 };
}

/**
 * 按 raw 重建某一天并校验；校验通过才写入（整天 DELETE + INSERT 在一个事务里）。
 * 返回 true 表示这一天的归档行与 raw 一致（或 raw 已清理、归档行保留）。
 */
function rebuildDay(client: any, day: string): boolean {
  const raw = aggregateRawDay(client, day);
  const existing = readArchivedDay(client, day);
  const archivedRow = client
    .prepare(`SELECT purged FROM archive_days WHERE utc_day = ?`)
    .get(day) as { purged: number } | undefined;

  if (raw.request_count === 0) {
    // purged=1：这一天 raw 已按策略清理过，归档行是唯一数据源，保留（迟到数据走累加）。
    if (archivedRow?.purged === 1) return true;
    // 其余情况：这一天现在已经没有 raw 数据（被删干净 / 从未有数据）→ 归档行必须跟着清掉。
    // 否则删掉某天全部记录后，标脏重建会走这条分支把旧聚合留下，归档区永久多算。
    if (existing) {
      client.prepare(`DELETE FROM token_daily_total WHERE utc_day = ?`).run(day);
      client.prepare(`DELETE FROM archive_days WHERE utc_day = ?`).run(day);
    }
    return true;
  }

  const tx = client.transaction(() => {
    client
      .prepare(`DELETE FROM token_daily_total WHERE utc_day = ?`)
      .run(day);
    client
      .prepare(
        `INSERT INTO token_daily_total
           (utc_day, input, cache_read, cache_write, output, request_count)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        day,
        raw.input,
        raw.cache_read,
        raw.cache_write,
        raw.output,
        raw.request_count
      );
    // 校验：读回落库后的行，与重新从 raw 聚合的结果逐字段比对。
    // 这一步能抓住列顺序错位、漏列、旧库 NULL 语义等「聚合对但写入错」的问题。
    const stored = readArchivedDay(client, day);
    const ok =
      stored !== null &&
      toNum(stored.input) === toNum(raw.input) &&
      toNum(stored.cache_read) === toNum(raw.cache_read) &&
      toNum(stored.cache_write) === toNum(raw.cache_write) &&
      toNum(stored.output) === toNum(raw.output) &&
      toNum(stored.request_count) === toNum(raw.request_count);
    if (!ok) {
      throw new Error(`archive verification failed for ${day}`);
    }
    client
      .prepare(
        `INSERT INTO archive_days (utc_day, source_max_id, source_row_count, purged, archived_at)
         VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(utc_day) DO UPDATE SET
           source_max_id = excluded.source_max_id,
           source_row_count = excluded.source_row_count,
           purged = 0,
           archived_at = excluded.archived_at`
      )
      .run(day, raw.max_id, raw.request_count, new Date().toISOString());
  });

  try {
    tx();
    return true;
  } catch (error) {
    console.error(`[archive] rebuild failed for ${day}:`, error);
    return false;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

let running = false;
let lastRequestedAt = 0;

/**
 * 请求尽早跑一轮归档（不阻塞调用方）。ingest 补推历史行时用。
 * 60s 去抖：全量重推会分很多批到达，每批都起一轮没有必要；
 * 真正落库的天由 id 水位统一发现，跑一轮就能处理所有新行。
 */
export function requestArchivePass(reason: string): void {
  const now = Date.now();
  if (now - lastRequestedAt < 60_000) return;
  lastRequestedAt = now;
  void runArchivePass().catch((error) => {
    // 失败时清掉去抖时间窗，让下一批 ingest 能立即重试（否则要等到 6h 调度）
    lastRequestedAt = 0;
    console.error(`[archive] pass requested by ${reason} failed:`, error);
  });
}

/**
 * 归档一轮：
 * 1. 找出「新数据落在 cutoff 之前」的天 + 显式标脏的天，逐天重建（校验不过不进 cutoff）
 * 2. 推进 cutoff（全部成功 → 窗口边界；有失败 → 退到最早失败那天）
 * 3. 清理 `>= nextCutoff` 的归档行（保留天数调大时这段由 raw 提供）
 * 4. 推进 id 水位
 *
 * **trim 必须在 cutoff 写入之后**：查询侧严格按 `utc_day < cutoff` 读归档段，`>= cutoff`
 * 的残留行本来就不可见，所以晚删不会双算；反过来先删再写 cutoff 会留一个窗口 ——
 * 进程在两者之间被杀时，`[新 cutoff, 旧 cutoff)` 既不在归档段（行已删）也不在 raw 段
 * （`created_at >= cutoff` 把它排除），若期间又把保留天数改回原值，那几天再无任何通道
 * 能发现它（band 条件不成立、id 全早于水位、不在 dirty 表），就是整天级永久少计。
 * 删除下界用 `nextCutoff` 而不是 `cutoffDay`：有失败时前者才是在生效的边界。
 *
 * 一天一事务，天与天之间让出事件循环 —— 归档期间网关写请求最多等一次几十行的 INSERT。
 */
export async function runArchivePass(now = new Date()): Promise<ArchivePassResult> {
  await initDatabase();
  if (running) {
    return {
      skipped: true,
      cutoffDay: await getArchiveCutoffDay(),
      rebuiltDays: 0,
      failedDays: 0,
      trimmedDays: 0,
      scannedNewRows: false,
    };
  }
  running = true;
  const client = getRawClient();
  try {
    migrateArchiveTables(client);
    const retention = await getArchiveRetentionDays();
    const todayDay = utcDayOf(now.toISOString());
    const cutoffDay = shiftDayKey(todayDay, -retention);

    const previousCutoff = await getArchiveCutoffDay();

    // 1. 候选天：
    //    a) id 水位之后插入、且落在 cutoff 之前的行所覆盖的天（迟到/重推历史）
    //    b) 显式标脏的天
    //    c) **窗口出口带**：cutoff 前移时，刚退出保留窗口的那一天所有行的 id 都早于水位，
    //       永远进不了 a) —— 不按时间带单独捞出来重建，就会每过一天漏掉一天的全时段统计。
    const lastSeenRaw = await getSetting(SETTING_LAST_SEEN_ID);
    const lastSeen = lastSeenRaw === null ? 0 : Number(lastSeenRaw) || 0;
    const maxIdRow = client
      .prepare(`SELECT COALESCE(MAX(id), 0) AS maxId FROM token_records`)
      .get() as { maxId: number };
    const maxId = toNum(maxIdRow.maxId);

    const candidates = new Set<string>();
    const dirtyRows = client
      .prepare(`SELECT utc_day FROM archive_dirty`)
      .all() as Array<{ utc_day: string }>;
    for (const row of dirtyRows) candidates.add(row.utc_day);

    if (maxId > lastSeen || candidates.size > 0) {
      const newOldDays = client
        .prepare(
          `SELECT substr(created_at, 1, 10) AS day
             FROM token_records
            WHERE id > ? AND created_at < ?
            GROUP BY day`
        )
        .all(lastSeen, dayKeyToUtcStart(cutoffDay)) as Array<{ day: string }>;
      for (const row of newOldDays) candidates.add(row.day);
    }

    if (previousCutoff && previousCutoff < cutoffDay) {
      const bandDays = client
        .prepare(
          `SELECT substr(created_at, 1, 10) AS day
             FROM token_records
            WHERE created_at >= ? AND created_at < ?
            GROUP BY day`
        )
        .all(
          dayKeyToUtcStart(previousCutoff),
          dayKeyToUtcStart(cutoffDay)
        ) as Array<{ day: string }>;
      for (const row of bandDays) candidates.add(row.day);
    }

    let rebuiltDays = 0;
    let failedDays = 0;
    let firstFailedDay: string | null = null;
    for (const day of Array.from(candidates).sort()) {
      if (day >= cutoffDay) continue; // 保留窗口内不归档
      if (rebuildDay(client, day)) {
        rebuiltDays += 1;
        client.prepare(`DELETE FROM archive_dirty WHERE utc_day = ?`).run(day);
      } else {
        failedDays += 1;
        if (firstFailedDay === null || day < firstFailedDay) firstFailedDay = day;
      }
      await yieldToEventLoop();
    }

    // 2. cutoff 推进：全部成功 → 推到保留窗口边界；出现失败 → 退到最早失败的那一天
    //    （它之前的天都已重建成功），保证查询侧不会把一个「有数据但没归档」的天算进归档区。
    //    允许回退：迟到数据让某个更早的天失败时，把 cutoff 退回那天比默默少算安全。
    const nextCutoff =
      failedDays === 0 || firstFailedDay === null
        ? cutoffDay
        : minDayKey(previousCutoff ?? cutoffDay, firstFailedDay);
    if (nextCutoff !== previousCutoff) {
      await setSetting(SETTING_CUTOFF, nextCutoff);
    }

    // 3. 清理 `>= nextCutoff` 的归档行（必须在 cutoff 写完之后，见函数头注释）。
    //    失败回退时会把 `[nextCutoff, cutoffDay)` 的旧行也清掉，下一轮重来，不留垃圾。
    const trimmed = client
      .prepare(`DELETE FROM token_daily_total WHERE utc_day >= ?`)
      .run(nextCutoff);
    client.prepare(`DELETE FROM archive_days WHERE utc_day >= ?`).run(nextCutoff);

    // 4. id 水位：只推进到本轮开始时看到的 maxId（期间新写入的行留给下一轮）
    if (maxId > lastSeen) {
      await setSetting(SETTING_LAST_SEEN_ID, String(maxId));
    }

    invalidateQueryCache();
    return {
      skipped: false,
      cutoffDay: nextCutoff,
      rebuiltDays,
      failedDays,
      trimmedDays: trimmed.changes ?? 0,
      scannedNewRows: true,
    };
  } finally {
    running = false;
  }
}

/** 标记某一天需要重建（UPDATE 类改动没有新 id，id 水位发现不了）。 */
export async function markArchiveDayDirty(
  day: string,
  reason: string
): Promise<void> {
  await initDatabase();
  const client = getRawClient();
  migrateArchiveTables(client);
  client
    .prepare(
      `INSERT INTO archive_dirty (utc_day, reason, created_at) VALUES (?, ?, ?)
       ON CONFLICT(utc_day) DO UPDATE SET reason = excluded.reason`
    )
    .run(day, reason, new Date().toISOString());
  invalidateQueryCache();
}

// ---- 查询侧：归档区 + raw 窗口的双源合并 ----

export interface GlobalTotalRow {
  group: string;
  totalInput: number;
  totalInputCached: number;
  totalInputUncached: number;
  totalOutput: number;
  totalCacheWrite: number;
  count: number;
  firstActiveAt?: string;
  lastActiveAt?: string;
}

function emptyGlobalTotal(): GlobalTotalRow {
  return {
    group: "total",
    totalInput: 0,
    totalInputCached: 0,
    totalInputUncached: 0,
    totalOutput: 0,
    totalCacheWrite: 0,
    count: 0,
  };
}

/**
 * 全时段总量（不受筛选影响）：
 * - 归档段：`utc_day < cutoff` 的日行求和
 * - raw 段：`created_at >= cutoff 起点`（cutoff 为 null 时就是整表）
 */
export async function queryGlobalTotal(): Promise<GlobalTotalRow> {
  await initDatabase();
  const client = getRawClient();
  const cutoff = await getArchiveCutoffDay();
  const total = emptyGlobalTotal();

  const archived = client
    .prepare(
      `SELECT COALESCE(SUM(input), 0) input,
              COALESCE(SUM(cache_read), 0) cache_read,
              COALESCE(SUM(cache_write), 0) cache_write,
              COALESCE(SUM(output), 0) output,
              COALESCE(SUM(request_count), 0) request_count,
              MIN(utc_day) first_day,
              MAX(utc_day) last_day
         FROM token_daily_total
        WHERE utc_day < ?`
    )
    .get(cutoff ?? "") as {
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    request_count: number;
    first_day: string | null;
    last_day: string | null;
  };

  // raw 段：归档上界之后的明细（cutoff 为 null → 全表）
  const rawWhere = cutoff
    ? `WHERE created_at >= ? AND created_at < ?`
    : `WHERE created_at < ?`;
  const rawParams = cutoff
    ? [dayKeyToUtcStart(cutoff), FAR_FUTURE_ISO]
    : [FAR_FUTURE_ISO];
  const raw = client
    .prepare(
      `SELECT COALESCE(SUM(input_tokens), 0) input,
              COALESCE(SUM(cache_read), 0) cache_read,
              COALESCE(SUM(cache_write), 0) cache_write,
              COALESCE(SUM(output_tokens), 0) output,
              COUNT(*) request_count,
              MIN(created_at) first_at,
              MAX(created_at) last_at
         FROM token_records ${rawWhere}`
    )
    .get(...rawParams) as {
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    request_count: number;
    first_at: string | null;
    last_at: string | null;
  };

  total.totalInputUncached = toNum(archived.input) + toNum(raw.input);
  total.totalInputCached = toNum(archived.cache_read) + toNum(raw.cache_read);
  total.totalInput = total.totalInputUncached + total.totalInputCached;
  total.totalOutput = toNum(archived.output) + toNum(raw.output);
  total.totalCacheWrite = toNum(archived.cache_write) + toNum(raw.cache_write);
  total.count = toNum(archived.request_count) + toNum(raw.request_count);
  total.firstActiveAt = archived.first_day
    ? `${archived.first_day}T00:00:00.000Z`
    : (raw.first_at ?? undefined);
  total.lastActiveAt = raw.last_at ?? undefined;
  return total;
}

/**
 * 按日总量（365 天热力图，不受筛选影响）：
 * - 归档段：`utc_day < cutoff`，键是 UTC 日
 * - raw 段：`created_at >= max(起点, cutoff)`，键是浏览器本地日
 * 两段的日集合天然不相交（归档只输出 cutoff 之前的天），不会重也不会漏；
 * 唯一差异是归档段的日界按 UTC，30 天以前的热力图格子最多偏 8 小时。
 */
export async function queryGlobalDaily(
  days: number,
  timezoneOffsetMinutes: number
): Promise<ArchiveDayRow[]> {
  await initDatabase();
  const client = getRawClient();
  const cutoff = await getArchiveCutoffDay();
  const startDayKey = computeRangeStartDateKey(days, timezoneOffsetMinutes);
  const rawStart = localDateKeyToUtcStartISO(startDayKey, timezoneOffsetMinutes);

  const rows = new Map<string, ArchiveDayRow>();

  // 累加写入：归档段的键是 UTC 日、raw 段的键是本地日，两者在 UTC 以西时区
  // （tzOffset > 0，例如美洲）会撞到同一个键 —— 此时必须相加，否则 raw 段的那几个小时
  // 会把整天的归档行覆盖掉，热力图合计少整天数据。
  const addRow = (
    day: string,
    values: {
      totalInputCached: number;
      totalInputUncached: number;
      totalOutput: number;
      totalCacheWrite: number;
      count: number;
    }
  ) => {
    const existing = rows.get(day);
    if (existing) {
      existing.totalInputCached += values.totalInputCached;
      existing.totalInputUncached += values.totalInputUncached;
      existing.totalInput =
        existing.totalInputCached + existing.totalInputUncached;
      existing.totalOutput += values.totalOutput;
      existing.totalCacheWrite += values.totalCacheWrite;
      existing.count += values.count;
      return;
    }
    rows.set(day, {
      group: day,
      totalInput: values.totalInputCached + values.totalInputUncached,
      totalInputCached: values.totalInputCached,
      totalInputUncached: values.totalInputUncached,
      totalOutput: values.totalOutput,
      totalCacheWrite: values.totalCacheWrite,
      count: values.count,
    });
  };
  const archived = client
    .prepare(
      `SELECT utc_day AS day,
              input, cache_read, cache_write, output, request_count
         FROM token_daily_total
        WHERE utc_day < ? AND utc_day >= ?`
    )
    .all(
      cutoff ?? "",
      startDayKey
    ) as Array<{
    day: string;
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    request_count: number;
  }>;
  for (const row of archived) {
    addRow(row.day, {
      totalInputCached: toNum(row.cache_read),
      totalInputUncached: toNum(row.input),
      totalOutput: toNum(row.output),
      totalCacheWrite: toNum(row.cache_write),
      count: toNum(row.request_count),
    });
  }

  // raw 段：本地日分桶，起取 max(区间起点, cutoff 起点)
  const cutoffStart = cutoff ? dayKeyToUtcStart(cutoff) : null;
  const effectiveRawStart =
    cutoffStart && cutoffStart > rawStart ? cutoffStart : rawStart;
  // 本地日 = UTC + (-getTimezoneOffset()) 分钟，与 getDateGroupExpr 的 modifiers 同源
  const offsetModifier = `${-timezoneOffsetMinutes >= 0 ? "+" : "-"}${Math.abs(
    -timezoneOffsetMinutes
  )} minutes`;
  const raw = client
    .prepare(
      `SELECT strftime('%Y-%m-%d', created_at, ?) AS day,
              COALESCE(SUM(input_tokens), 0) input,
              COALESCE(SUM(cache_read), 0) cache_read,
              COALESCE(SUM(cache_write), 0) cache_write,
              COALESCE(SUM(output_tokens), 0) output,
              COUNT(*) request_count
         FROM token_records
        WHERE created_at >= ? AND created_at < ?
        GROUP BY day`
    )
    .all(offsetModifier, effectiveRawStart, FAR_FUTURE_ISO) as Array<{
    day: string;
    input: number;
    cache_read: number;
    cache_write: number;
    output: number;
    request_count: number;
  }>;
  for (const row of raw) {
    addRow(row.day, {
      totalInputCached: toNum(row.cache_read),
      totalInputUncached: toNum(row.input),
      totalOutput: toNum(row.output),
      totalCacheWrite: toNum(row.cache_write),
      count: toNum(row.request_count),
    });
  }

  return Array.from(rows.values()).sort((a, b) =>
    a.group.localeCompare(b.group)
  );
}
