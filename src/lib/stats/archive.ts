// 全时段聚合的归档区（`token_daily_total`）：
//
// 全时段只需要两种聚合 —— 总量（Total Summary）与按 UTC 日总量（Heatmap 的归档段）。
// 两者都不需要 provider/model/agent 维度（筛选只作用于 Today + Trends，见
// docs/agents/data-conventions.md「筛选作用范围」），所以一天只有一行。
//
// 归档语义：覆盖 `[最早数据日, cutoff)` 的 UTC 日，`cutoff` 之前的天由归档表提供、
// 之后的天由 raw 明细提供，任何查询都按 `utc_day < cutoff` 二选一，不重叠、不遗漏。
// cutoff 只在校验通过后单调推进（见 runArchivePass）。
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

  // raw 已被清理（或这一天的数据全被删掉）时不能重建 —— 重建会把历史聚合抹成空。
  // 保留现有归档行，并把它标记为 purged，后续迟到数据走累加而不是整日替换。
  if (raw.request_count === 0) {
    if (existing) return true;
    return false;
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

// 已归档的天是否连续：返回连续覆盖之后的第一天（exclusive）。
function computeContiguousCutoff(client: any, limitDay: string): string | null {
  const rows = client
    .prepare(
      `SELECT utc_day FROM archive_days WHERE utc_day < ? ORDER BY utc_day ASC`
    )
    .all(limitDay) as Array<{ utc_day: string }>;
  if (rows.length === 0) return null;
  let expected = rows[0].utc_day;
  for (const row of rows) {
    if (row.utc_day !== expected) break;
    expected = shiftDayKey(expected, 1);
  }
  return expected;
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
    console.error(`[archive] pass requested by ${reason} failed:`, error);
  });
}

/**
 * 归档一轮：
 * 1. 清理超出保留窗口的归档行（保留天数调大时，raw 还在，回退由 raw 提供）
 * 2. 找出「新数据落在 cutoff 之前」的天 + 显式标脏的天，逐天重建（校验不过不进 cutoff）
 * 3. 按 archive_days 的连续性推进 cutoff
 * 4. 推进 id 水位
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

    // 1. 保留窗口内的归档行要被移除：这段区间由 raw 提供，留着会双算。
    const trimmed = client
      .prepare(`DELETE FROM token_daily_total WHERE utc_day >= ?`)
      .run(cutoffDay);
    client.prepare(`DELETE FROM archive_days WHERE utc_day >= ?`).run(cutoffDay);

    // 2. 候选天：id 水位之后插入、且落在 cutoff 之前的行所覆盖的天；外加显式标脏的天。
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

    let rebuiltDays = 0;
    let failedDays = 0;
    for (const day of Array.from(candidates).sort()) {
      if (day >= cutoffDay) continue; // 保留窗口内不归档
      if (rebuildDay(client, day)) {
        rebuiltDays += 1;
        client.prepare(`DELETE FROM archive_dirty WHERE utc_day = ?`).run(day);
      } else {
        failedDays += 1;
      }
      await yieldToEventLoop();
    }

    // 3. cutoff 推进：本轮没有失败的天就推到保留窗口边界（空天不需要归档行，它的值本来就是 0，
    //    不构成“缺口”）；出现失败时回退到 archive_days 的连续边界，保证查询侧不会跳过
    //    一天有数据但归档失败的天。
    const contiguous =
      failedDays === 0
        ? cutoffDay
        : (computeContiguousCutoff(client, cutoffDay) ?? cutoffDay);
    const previous = await getArchiveCutoffDay();
    if (contiguous && contiguous !== previous) {
      await setSetting(SETTING_CUTOFF, contiguous);
    }

    // 4. id 水位：只推进到本轮开始时看到的 maxId（期间新写入的行留给下一轮）
    if (maxId > lastSeen) {
      await setSetting(SETTING_LAST_SEEN_ID, String(maxId));
    }

    invalidateQueryCache();
    return {
      skipped: false,
      cutoffDay: contiguous ?? previous,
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
    rows.set(row.day, {
      group: row.day,
      totalInput: toNum(row.input) + toNum(row.cache_read),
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
    rows.set(row.day, {
      group: row.day,
      totalInput: toNum(row.input) + toNum(row.cache_read),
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
