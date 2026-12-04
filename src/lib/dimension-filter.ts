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

/** 记录里出现过的设备（被删除的设备 device_id 已置 NULL，不会出现在这里） */
export async function loadDeviceOptions(): Promise<
  Array<{ id: string; name: string }>
> {
  const idRows = (await db
    .selectDistinct({ deviceId: tokenRecords.deviceId })
    .from(tokenRecords)
    .where(isNotNull(tokenRecords.deviceId))) as Array<{ deviceId: number | null }>;
  const ids = idRows
    .map((row) => row.deviceId)
    .filter((id): id is number => typeof id === "number");
  if (ids.length === 0) return [];

  const devices = (await db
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
  }>;

  const labels = new Set(devices.map((d) => deviceLabel(d.name, d.fingerprint)));
  return Array.from(labels)
    .sort((a, b) => a.localeCompare(b))
    .map((label) => ({ id: label, name: label }));
}

/** 记录里出现过的 vk 名（= token_records.agent 的去重值） */
export async function loadVkOptions(): Promise<
  Array<{ id: string; name: string }>
> {
  const rows = (await db
    .selectDistinct({ vkName: tokenRecords.agent })
    .from(tokenRecords)) as Array<{ vkName: string }>;
  return rows
    .map((row) => row.vkName)
    .filter((name): name is string => typeof name === "string")
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ id: name, name }));
}

/** 选项值 → SQL 条件素材；任一名未命中 → DimensionFilterError（调用方转 400） */
export async function resolveDimensionFilter(
  deviceNames: string[],
  vkNames: string[]
): Promise<DimensionFilter> {
  let deviceIds: number[] | null = null;
  if (deviceNames.length > 0) {
    const wanted = new Set(deviceNames);
    const idRows = (await db
      .selectDistinct({
        deviceId: tokenRecords.deviceId,
      })
      .from(tokenRecords)
      .where(isNotNull(tokenRecords.deviceId))) as Array<{ deviceId: number | null }>;
    const ids = idRows
      .map((row) => row.deviceId)
      .filter((id): id is number => typeof id === "number");
    const deviceRows = ids.length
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

    const matched: number[] = [];
    const labels = new Set<string>();
    for (const row of deviceRows) {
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
    const rows = (await db
      .selectDistinct({ vkName: tokenRecords.agent })
      .from(tokenRecords)) as Array<{ vkName: string }>;
    const known = new Set(rows.map((row) => row.vkName));
    const unknown = vkNames.filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new DimensionFilterError(`Unknown key: ${unknown.join(", ")}`);
    }
    resolvedVkNames = vkNames;
  }

  return { deviceIds, vkNames: resolvedVkNames };
}
