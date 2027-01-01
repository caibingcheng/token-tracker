// 筛选项（Provider / Model / Agent / Key）的进程内缓存。
//
// 背景：这四项的选项值都是 `SELECT DISTINCT <列>` 全表/全索引扫描（200 万行实测
// provider 168ms、model 262ms、user_agent 121ms、agent 132ms）。Dashboard 打开时
// 五个筛选项并发请求，但 better-sqlite3 是同步驱动、服务端串行执行 —— 合计约 0.6s
// 的事件循环占用，比 Dashboard 自己的查询还贵。选项值本身只有几十个，值得缓存。
//
// 只缓存**原始值**（provider 名、`(model, provider)` 对、原始 UA、vk 名），
// 归一化 / 匿名化 / Agent 派生都在读时做 —— 所以改 model_aliases、hidden_providers、
// agent_aliases 时不需要失效缓存，历史选项会按新配置重新展示。
//
// 失效只有两类：
// 1. 新值写入：`noteRecordValues()` 在写库后调用，用内存 Set 做 O(1) 判断，
//    只有出现从未见过的值时才丢掉对应维度 —— 新 agent 立即出现，不需要 TTL 等待。
// 2. 行被删除（如删除同步实例的推送历史）：`invalidateFilterOptionCaches()` 全清。
//
// TTL 只是兜底（防内存泄漏 / 极端情况下的失效遗漏），不是新鲜度策略。
import { db, tokenRecords } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";

const TTL_MS = 10 * 60_000;

interface Cached<T> {
  at: number;
  value: T;
  // 命中判断用的索引（原始值的 Set），新写入时 O(1) 查
  known: Set<string>;
}

interface Dims {
  providers: Cached<string[]>;
  models: Cached<Array<{ model: string; provider: string | null }>>;
  userAgents: Cached<Array<string | null>>;
  keys: Cached<string[]>;
}

const cache: Partial<Dims> = {};

function fresh<T>(entry: Cached<T> | undefined): boolean {
  return entry !== undefined && Date.now() - entry.at < TTL_MS;
}

export async function loadProviderOptions(): Promise<string[]> {
  if (fresh(cache.providers)) return cache.providers!.value;
  const rows = (await withSkipCache(async () =>
    db.selectDistinct({ provider: tokenRecords.provider }).from(tokenRecords)
  )) as Array<{ provider: string | null }>;
  const values = rows
    .map((r) => r.provider)
    .filter((p): p is string => typeof p === "string");
  cache.providers = { at: Date.now(), value: values, known: new Set(values) };
  return values;
}

export async function loadModelDimensionOptions(): Promise<
  Array<{ model: string; provider: string | null }>
> {
  if (fresh(cache.models)) return cache.models!.value;
  const rows = (await withSkipCache(async () =>
    db
      .selectDistinct({
        model: tokenRecords.model,
        provider: tokenRecords.provider,
      })
      .from(tokenRecords)
  )) as Array<{ model: string | null; provider: string | null }>;
  const values = rows.filter(
    (r): r is { model: string; provider: string | null } =>
      typeof r.model === "string"
  );
  cache.models = {
    at: Date.now(),
    value: values,
    known: new Set(values.map((r) => `${r.provider ?? ""}\u0000${r.model}`)),
  };
  return values;
}

export async function loadUserAgentOptions(): Promise<Array<string | null>> {
  if (fresh(cache.userAgents)) return cache.userAgents!.value;
  const rows = (await withSkipCache(async () =>
    db.selectDistinct({ ua: tokenRecords.userAgent }).from(tokenRecords)
  )) as Array<{ ua: string | null }>;
  const values = rows.map((r) => r.ua);
  cache.userAgents = {
    at: Date.now(),
    value: values,
    known: new Set(values.map((v) => v ?? "\u0000null")),
  };
  return values;
}

/** vk 名集合（= `token_records.agent` 的去重值） */
export async function loadKeyDimensionOptions(): Promise<string[]> {
  if (fresh(cache.keys)) return cache.keys!.value;
  const rows = (await withSkipCache(async () =>
    db.selectDistinct({ vkName: tokenRecords.agent }).from(tokenRecords)
  )) as Array<{ vkName: string | null }>;
  const values = rows
    .map((r) => r.vkName)
    .filter((v): v is string => typeof v === "string");
  cache.keys = { at: Date.now(), value: values, known: new Set(values) };
  return values;
}

export interface RecordValues {
  provider?: string | null;
  model?: string | null;
  agent?: string | null;
  userAgent?: string | null;
}

/**
 * 写库后调用：出现从未见过的值时丢掉对应维度的缓存（O(1)，不需要查库）。
 * 缓存未建立时什么也不做 —— 那次读本来就会重新扫描。
 */
export function noteRecordValues(values: RecordValues): void {
  const { provider, model, agent, userAgent } = values;
  if (provider != null && cache.providers && !cache.providers.known.has(provider)) {
    delete cache.providers;
  }
  if (
    model != null &&
    cache.models &&
    !cache.models.known.has(`${provider ?? ""}\u0000${model}`)
  ) {
    delete cache.models;
  }
  if (agent != null && cache.keys && !cache.keys.known.has(agent)) {
    delete cache.keys;
  }
  if (
    cache.userAgents &&
    !cache.userAgents.known.has(userAgent ?? "\u0000null")
  ) {
    delete cache.userAgents;
  }
}

/** 全清：删除记录（同步实例清理）、或任何无法逐值判断的批量变更后调用。 */
export function invalidateFilterOptionCaches(): void {
  delete cache.providers;
  delete cache.models;
  delete cache.userAgents;
  delete cache.keys;
}
