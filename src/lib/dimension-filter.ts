// device / vk 两个维度筛选（Dashboard 与 Records 共用）。
//
// - device：`token_records.device_id` → `devices` 表；选项值是设备展示名
//   （`devices.name`，为空时回退 `fingerprint` 前 8 位，与 Records 表格同一口径）
// - vk：直接把 `token_records.agent` 列当 vk 名用 —— 写库时该列就是 `virtual_keys.name`
//   （`proxy.ts` / `device/report` 都写 vk 名），sync 推送来源带 `remote/{instance}/` 前缀，
//   因此按「记录里显示的名字」精确匹配，历史改名不会追溯
//
// 两个维度都是 inclusion 语义：空数组 = 不筛选，多值取并集。

import { db, tokenRecords, devicesTable } from "@/lib/db";
import { inArray, isNotNull } from "drizzle-orm";
import { loadKeyDimensionOptions } from "@/lib/filter-options";

export interface DimensionFilter {
  deviceIds: number[] | null;
  vkNames: string[] | null;
}

/** 与 Records 表格 / 筛选下拉一致的设备展示名 */
export function deviceLabel(
  name: string | null,
  fingerprint: string
): string {
  return name ?? fingerprint.slice(0, 8);
}

export class DimensionFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DimensionFilterError";
  }
}

// 设备选项缓存：选项来自 `token_records.device_id` 的 DISTINCT（200 万行索引扫描 ~100ms），
// 但值只有个位数。只缓存**原始值**（device_id 集合 + devices 行的 name/fingerprint），
// 展示名仍然每次按最新数据拼 —— 所以设备改名/删除时需调 `invalidateDeviceOptionsCache()`。
let deviceOptionsCache: {
  at: number;
  ids: Set<number>;
  devices: Array<{ id: number; name: string | null; fingerprint: string }>;
} | null = null;
const DEVICE_OPTIONS_TTL_MS = 10 * 60_000;

export function invalidateDeviceOptionsCache(): void {
  deviceOptionsCache = null;
}

/** 写库后调用：出现新 device_id 时丢掉设备选项缓存（O(1)） */
export function noteRecordDevice(deviceId: number | null | undefined): void {
  if (deviceId == null || !deviceOptionsCache) return;
  if (!deviceOptionsCache.ids.has(deviceId)) deviceOptionsCache = null;
}

/** 记录里出现过的设备（被删除的设备 device_id 已置 NULL，不会出现在这里） */
export async function loadDeviceOptions(): Promise<
  Array<{ id: string; name: string }>
> {
  const cached = deviceOptionsCache;
  if (cached && Date.now() - cached.at < DEVICE_OPTIONS_TTL_MS) {
    return toDeviceOptions(cached.devices);
  }

  const idRows = (await db
    .selectDistinct({ deviceId: tokenRecords.deviceId })
    .from(tokenRecords)
    .where(isNotNull(tokenRecords.deviceId))) as Array<{ deviceId: number | null }>;
  const ids = idRows
    .map((row) => row.deviceId)
    .filter((id): id is number => typeof id === "number");
  const devices = ids.length
    ? ((await db
        .select({
          id: devicesTable.id,
          name: devicesTable.name,
          fingerprint: devicesTable.fingerprint,
        })
        .from(devicesTable)
        .where(inArray(devicesTable.id, ids))) as Array<{
        id: number;
        name: string | null;
        fingerprint: string;
      }>)
    : [];

  deviceOptionsCache = { at: Date.now(), ids: new Set(ids), devices };
  return toDeviceOptions(devices);
}

/** 记录里出现过的设备（带 name/fingerprint，供 device 筛选反找 id） */
export async function loadDeviceEntries(): Promise<
  Array<{ id: number; name: string | null; fingerprint: string }>
> {
  await loadDeviceOptions();
  return deviceOptionsCache?.devices ?? [];
}

function toDeviceOptions(
  devices: Array<{ id: number; name: string | null; fingerprint: string }>
): Array<{ id: string; name: string }> {
  const labels = new Set(devices.map((d) => deviceLabel(d.name, d.fingerprint)));
  return Array.from(labels)
    .sort((a, b) => a.localeCompare(b))
    .map((label) => ({ id: label, name: label }));
}

/** 选项值 → SQL 条件素材；任一名未命中 → DimensionFilterError（调用方转 400） */
export async function resolveDimensionFilter(
  deviceNames: string[],
  vkNames: string[]
): Promise<DimensionFilter> {
  let deviceIds: number[] | null = null;
  if (deviceNames.length > 0) {
    const wanted = new Set(deviceNames);
    // 与选项下拉同源（带缓存）：避免每次带 device 筛选的请求都做一次 DISTINCT 全扫
    const known = await loadDeviceEntries();

    const matched: number[] = [];
    const labels = new Set<string>();
    for (const row of known) {
      const label = deviceLabel(row.name, row.fingerprint);
      labels.add(label);
      if (wanted.has(label)) matched.push(row.id);
    }
    const unknown = deviceNames.filter((label) => !labels.has(label));
    if (unknown.length > 0) {
      throw new DimensionFilterError(`Unknown device: ${unknown.join(", ")}`);
    }
    deviceIds = Array.from(new Set(matched)).sort((a, b) => a - b);
  }

  let resolvedVkNames: string[] | null = null;
  if (vkNames.length > 0) {
    // 与 /api/keys 同源（带缓存）
    const known = new Set(await loadKeyDimensionOptions());
    const unknown = vkNames.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new DimensionFilterError(`Unknown key: ${unknown.join(", ")}`);
    }
    resolvedVkNames = vkNames;
  }

  return { deviceIds, vkNames: resolvedVkNames };
}
