// device-only provider 的绑定 / 设备公钥封密数据层（仅中心使用）。
// 核心不变量：device-only provider 的 keys 只以「设备公钥封密」形式落库（upstream_key_seals），
// host 不保存可解密副本；upstream_keys.api_key_encrypted 只放占位 marker。
import { and, eq, inArray } from "drizzle-orm";
import {
  db,
  initDatabase,
  devicesTable,
  upstreamDeviceBindingsTable,
  upstreamKeySealsTable,
  upstreamKeysTable,
  upstreamsTable,
} from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import { sealDeviceKey } from "@/lib/gateway/lease";

export const DEVICE_ONLY_KEY_MARKER = "device-only:v1";

export interface BoundDevice {
  id: number;
  name: string | null;
  fingerprint: string;
  publicKey: string;
  revokedAt: string | null;
}

export type BindableDevice = Pick<BoundDevice, "id" | "publicKey" | "name" | "fingerprint">;

export async function getBoundDevices(upstreamId: number): Promise<BoundDevice[]> {
  await initDatabase();
  return withSkipCache(async () => {
    const rows = await db
      .select({
        id: devicesTable.id,
        name: devicesTable.name,
        fingerprint: devicesTable.fingerprint,
        publicKey: devicesTable.publicKey,
        revokedAt: devicesTable.revokedAt,
      })
      .from(upstreamDeviceBindingsTable)
      .innerJoin(devicesTable, eq(upstreamDeviceBindingsTable.deviceId, devicesTable.id))
      .where(eq(upstreamDeviceBindingsTable.upstreamId, upstreamId));
    return rows
      .map((r: any): BoundDevice => ({
        id: Number(r.id),
        name: r.name ?? null,
        fingerprint: r.fingerprint,
        publicKey: r.publicKey,
        revokedAt: r.revokedAt ?? null,
      }))
      .sort((a: BoundDevice, b: BoundDevice) => a.id - b.id);
  });
}

// 全部 upstream 的绑定（GET /api/admin/upstreams 列表用，避免 N+1）
export async function listAllBindings(): Promise<Map<number, BoundDevice[]>> {
  await initDatabase();
  return withSkipCache(async () => {
    const rows = await db
      .select({
        upstreamId: upstreamDeviceBindingsTable.upstreamId,
        id: devicesTable.id,
        name: devicesTable.name,
        fingerprint: devicesTable.fingerprint,
        publicKey: devicesTable.publicKey,
        revokedAt: devicesTable.revokedAt,
      })
      .from(upstreamDeviceBindingsTable)
      .innerJoin(devicesTable, eq(upstreamDeviceBindingsTable.deviceId, devicesTable.id));
    const map = new Map<number, BoundDevice[]>();
    for (const r of rows as any[]) {
      const list = map.get(Number(r.upstreamId)) ?? [];
      list.push({
        id: Number(r.id),
        name: r.name ?? null,
        fingerprint: r.fingerprint,
        publicKey: r.publicKey,
        revokedAt: r.revokedAt ?? null,
      });
      map.set(Number(r.upstreamId), list);
    }
    for (const list of map.values()) list.sort((a, b) => a.id - b.id);
    return map;
  });
}

// 每 upstream 的 seal 数量（判断 unrecoverable 用）
export async function listSealCountsByUpstream(): Promise<Map<number, number>> {
  await initDatabase();
  return withSkipCache(async () => {
    const rows = await db
      .select({ upstreamId: upstreamKeysTable.upstreamId, deviceId: upstreamKeySealsTable.deviceId })
      .from(upstreamKeySealsTable)
      .innerJoin(upstreamKeysTable, eq(upstreamKeySealsTable.upstreamKeyId, upstreamKeysTable.id));
    const map = new Map<number, number>();
    for (const r of rows as any[]) {
      const id = Number(r.upstreamId);
      map.set(id, (map.get(id) ?? 0) + 1);
    }
    return map;
  });
}

export async function getUpstreamDeviceOnly(upstreamId: number): Promise<boolean> {
  await initDatabase();
  return withSkipCache(async () => {
    const rows = await db
      .select({ deviceOnly: upstreamsTable.deviceOnly })
      .from(upstreamsTable)
      .where(eq(upstreamsTable.id, upstreamId));
    return rows[0]?.deviceOnly === 1;
  });
}

// 校验待绑定设备：必须全部是已存在且未撤销的 device（去重后非空）
export async function resolveBindableDevices(
  rawIds: unknown
): Promise<{ ok: true; devices: BindableDevice[] } | { ok: false; error: string }> {
  await initDatabase();
  if (!Array.isArray(rawIds)) return { ok: false, error: "deviceIds must be an array" };
  const ids = Array.from(
    new Set(
      rawIds
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  );
  if (ids.length === 0) {
    return { ok: false, error: "Device-only provider requires at least one bound device" };
  }
  if (ids.length !== new Set(rawIds.map((v) => Number(v))).size) {
    return { ok: false, error: "Invalid deviceIds" };
  }
  const rows = await db
    .select()
    .from(devicesTable)
    .where(inArray(devicesTable.id, ids));
  if (rows.length !== ids.length) {
    return { ok: false, error: "Device not found" };
  }
  const revoked = rows.find((r: any) => r.revokedAt !== null);
  if (revoked) {
    return { ok: false, error: "Cannot bind a revoked device" };
  }
  const byId = new Map<number, any>(rows.map((r: any) => [Number(r.id), r]));
  return {
    ok: true,
    devices: ids.map((id) => {
      const row = byId.get(id)!;
      return {
        id,
        publicKey: row.publicKey,
        name: row.name ?? null,
        fingerprint: row.fingerprint,
      };
    }),
  };
}

export async function setBindings(upstreamId: number, deviceIds: number[]): Promise<void> {
  await initDatabase();
  await withSkipCache(async () => {
    db.transaction((tx: any) => {
      tx.delete(upstreamDeviceBindingsTable)
        .where(eq(upstreamDeviceBindingsTable.upstreamId, upstreamId))
        .run();
      const now = new Date().toISOString();
      for (const deviceId of deviceIds) {
        tx.insert(upstreamDeviceBindingsTable)
          .values({ upstreamId, deviceId, createdAt: now })
          .run();
      }
    });
  });
}

export async function addBindings(upstreamId: number, deviceIds: number[]): Promise<void> {
  await initDatabase();
  await withSkipCache(async () => {
    const now = new Date().toISOString();
    for (const deviceId of deviceIds) {
      await db
        .insert(upstreamDeviceBindingsTable)
        .values({ upstreamId, deviceId, createdAt: now })
        .onConflictDoNothing();
    }
  });
}

// 为单个 key 插入各绑定设备的封密副本（同 (key, device) 覆盖写）
export async function upsertKeySealsForDevices(
  upstreamId: number,
  keyId: number,
  apiKey: string,
  devices: BindableDevice[]
): Promise<void> {
  await initDatabase();
  await withSkipCache(async () => {
    db.transaction((tx: any) => {
      tx.delete(upstreamKeySealsTable)
        .where(eq(upstreamKeySealsTable.upstreamKeyId, keyId))
        .run();
      for (const device of devices) {
        const sealed = sealDeviceKey(apiKey, device.publicKey, { upstreamId, keyId });
        tx.insert(upstreamKeySealsTable)
          .values({ upstreamKeyId: keyId, deviceId: device.id, sealedKey: sealed })
          .run();
      }
    });
  });
}

// device-only provider 新增 key：占位 marker + 每个绑定设备一份封密
export async function insertDeviceOnlyKey(
  upstreamId: number,
  apiKey: string,
  enabled: boolean,
  devices: BindableDevice[]
): Promise<{ id: number; enabled: boolean; createdAt: string }> {
  await initDatabase();
  return withSkipCache(async () => {
    return db.transaction((tx: any) => {
      const inserted = tx
        .insert(upstreamKeysTable)
        .values({
          upstreamId,
          apiKeyEncrypted: DEVICE_ONLY_KEY_MARKER,
          enabled: enabled ? 1 : 0,
        })
        .returning()
        .get();
      const keyId = Number(inserted.id);
      for (const device of devices) {
        const sealed = sealDeviceKey(apiKey, device.publicKey, { upstreamId, keyId });
        tx.insert(upstreamKeySealsTable)
          .values({ upstreamKeyId: keyId, deviceId: device.id, sealedKey: sealed })
          .run();
      }
      return { id: keyId, enabled: inserted.enabled === 1, createdAt: inserted.createdAt };
    });
  });
}

// 判断 device-only provider 是否已进入「keys 不可恢复」状态（绑定设备清空，或有 key 却无任何 seal）
export async function isDeviceOnlyUnrecoverable(upstreamId: number): Promise<boolean> {
  await initDatabase();
  return withSkipCache(async () => {
    const rows = await db
      .select({ deviceOnly: upstreamsTable.deviceOnly })
      .from(upstreamsTable)
      .where(eq(upstreamsTable.id, upstreamId));
    if (rows[0]?.deviceOnly !== 1) return false;
    const bindings = await db
      .select({ deviceId: upstreamDeviceBindingsTable.deviceId })
      .from(upstreamDeviceBindingsTable)
      .where(eq(upstreamDeviceBindingsTable.upstreamId, upstreamId));
    const keys = await db
      .select({ id: upstreamKeysTable.id })
      .from(upstreamKeysTable)
      .where(eq(upstreamKeysTable.upstreamId, upstreamId));
    const seals = await db
      .select({ deviceId: upstreamKeySealsTable.deviceId })
      .from(upstreamKeySealsTable)
      .innerJoin(upstreamKeysTable, eq(upstreamKeySealsTable.upstreamKeyId, upstreamKeysTable.id))
      .where(eq(upstreamKeysTable.upstreamId, upstreamId));
    return bindings.length === 0 || (keys.length > 0 && seals.length === 0);
  });
}

// 解绑若干设备：删掉这些设备的 seals 与 binding 行（其他绑定设备不受影响）
export async function removeDeviceBindings(
  upstreamId: number,
  deviceIds: number[]
): Promise<void> {
  if (deviceIds.length === 0) return;
  await initDatabase();
  await withSkipCache(async () => {
    const keyRows = await db
      .select({ id: upstreamKeysTable.id })
      .from(upstreamKeysTable)
      .where(eq(upstreamKeysTable.upstreamId, upstreamId));
    for (const key of keyRows as any[]) {
      for (const deviceId of deviceIds) {
        await db
          .delete(upstreamKeySealsTable)
          .where(
            and(
              eq(upstreamKeySealsTable.upstreamKeyId, Number(key.id)),
              eq(upstreamKeySealsTable.deviceId, deviceId)
            )
          );
      }
    }
    for (const deviceId of deviceIds) {
      await db
        .delete(upstreamDeviceBindingsTable)
        .where(
          and(
            eq(upstreamDeviceBindingsTable.upstreamId, upstreamId),
            eq(upstreamDeviceBindingsTable.deviceId, deviceId)
          )
        );
    }
  });
}

// 普通 provider → device-only（单事务原子）：更新 upstreams 行（含 deviceOnly=1 + 本次其他字段）、
// 重建绑定设备、把存量 host 可解密的 keys 转成设备公钥封密（保持 key id / enabled）。
export async function convertUpstreamToDeviceOnly(
  upstreamId: number,
  entries: { keyId: number; apiKey: string; enabled: boolean }[],
  devices: BindableDevice[],
  deviceIds: number[],
  upstreamValues: Record<string, unknown>
): Promise<void> {
  await initDatabase();
  await withSkipCache(async () => {
    db.transaction((tx: any) => {
      tx.update(upstreamsTable)
        .set({ ...upstreamValues, deviceOnly: 1 })
        .where(eq(upstreamsTable.id, upstreamId))
        .run();
      tx.delete(upstreamDeviceBindingsTable)
        .where(eq(upstreamDeviceBindingsTable.upstreamId, upstreamId))
        .run();
      const now = new Date().toISOString();
      for (const deviceId of deviceIds) {
        tx.insert(upstreamDeviceBindingsTable)
          .values({ upstreamId, deviceId, createdAt: now })
          .run();
      }
      for (const entry of entries) {
        tx.update(upstreamKeysTable)
          .set({ apiKeyEncrypted: DEVICE_ONLY_KEY_MARKER })
          .where(eq(upstreamKeysTable.id, entry.keyId))
          .run();
        tx.delete(upstreamKeySealsTable)
          .where(eq(upstreamKeySealsTable.upstreamKeyId, entry.keyId))
          .run();
        for (const device of devices) {
          const sealed = sealDeviceKey(entry.apiKey, device.publicKey, {
            upstreamId,
            keyId: entry.keyId,
          });
          tx.insert(upstreamKeySealsTable)
            .values({ upstreamKeyId: entry.keyId, deviceId: device.id, sealedKey: sealed })
            .run();
        }
      }
    });
  });
}

// device-only 新增绑定设备时必须重新输入全部 keys：整体替换 key 集 + 重新封密给全部绑定设备
export async function replaceDeviceOnlyKeys(
  upstreamId: number,
  keys: { apiKey: string; enabled: boolean }[],
  devices: BindableDevice[]
): Promise<void> {
  await initDatabase();
  await withSkipCache(async () => {
    db.transaction((tx: any) => {
      const oldIds = tx
        .select({ id: upstreamKeysTable.id })
        .from(upstreamKeysTable)
        .where(eq(upstreamKeysTable.upstreamId, upstreamId))
        .all() as { id: number }[];
      for (const row of oldIds) {
        tx.delete(upstreamKeySealsTable)
          .where(eq(upstreamKeySealsTable.upstreamKeyId, row.id))
          .run();
      }
      tx.delete(upstreamKeysTable)
        .where(eq(upstreamKeysTable.upstreamId, upstreamId))
        .run();
      for (const key of keys) {
        const inserted = tx
          .insert(upstreamKeysTable)
          .values({
            upstreamId,
            apiKeyEncrypted: DEVICE_ONLY_KEY_MARKER,
            enabled: key.enabled ? 1 : 0,
          })
          .returning()
          .get();
        const keyId = Number(inserted.id);
        for (const device of devices) {
          const sealed = sealDeviceKey(key.apiKey, device.publicKey, { upstreamId, keyId });
          tx.insert(upstreamKeySealsTable)
            .values({ upstreamKeyId: keyId, deviceId: device.id, sealedKey: sealed })
            .run();
        }
      }
    });
  });
}

// relay plan 用：某台设备能解封的启用 keys（只返回有 seal 的；host 从不碰明文）
export async function loadSealedKeysForDevice(
  upstreamId: number,
  deviceId: number
): Promise<{ id: number; seal: string }[]> {
  await initDatabase();
  return withSkipCache(async () => {
    const rows = await db
      .select({
        id: upstreamKeysTable.id,
        seal: upstreamKeySealsTable.sealedKey,
      })
      .from(upstreamKeysTable)
      .innerJoin(
        upstreamKeySealsTable,
        and(
          eq(upstreamKeySealsTable.upstreamKeyId, upstreamKeysTable.id),
          eq(upstreamKeySealsTable.deviceId, deviceId)
        )
      )
      .where(and(eq(upstreamKeysTable.upstreamId, upstreamId), eq(upstreamKeysTable.enabled, 1)))
      .orderBy(upstreamKeysTable.id);
    return rows.map((r: any) => ({ id: Number(r.id), seal: r.seal }));
  });
}

// 路由上下文过滤用：device-only upstream 的 id ↔ 绑定设备集合
export async function loadDeviceOnlyBindings(): Promise<{
  deviceOnlyIds: Set<number>;
  boundDeviceIdsByUpstream: Map<number, Set<number>>;
}> {
  await initDatabase();
  return withSkipCache(async () => {
    const upstreamRows = await db
      .select({ id: upstreamsTable.id, deviceOnly: upstreamsTable.deviceOnly })
      .from(upstreamsTable);
    const deviceOnlyIds = new Set<number>(
      (upstreamRows as any[]).filter((r) => r.deviceOnly === 1).map((r) => Number(r.id))
    );
    const bindingRows = await db
      .select({
        upstreamId: upstreamDeviceBindingsTable.upstreamId,
        deviceId: upstreamDeviceBindingsTable.deviceId,
      })
      .from(upstreamDeviceBindingsTable);
    const boundDeviceIdsByUpstream = new Map<number, Set<number>>();
    for (const r of bindingRows as any[]) {
      const upId = Number(r.upstreamId);
      const set = boundDeviceIdsByUpstream.get(upId) ?? new Set<number>();
      set.add(Number(r.deviceId));
      boundDeviceIdsByUpstream.set(upId, set);
    }
    return { deviceOnlyIds, boundDeviceIdsByUpstream };
  });
}

// 删除一个设备后的清理：删 binding + seals；受影响的 device-only provider 若不再有绑定设备
// （或仍有 key 但已无任何 seal）→ enabled=0 停用（keys 不可恢复，只能删除重建）。
export async function cleanupAfterDeviceRemoved(
  deviceId: number
): Promise<{ disabledUpstreamIds: number[]; affectedUpstreamIds: number[] }> {
  await initDatabase();
  return withSkipCache(async () => {
    const affectedRows = await db
      .select({ upstreamId: upstreamDeviceBindingsTable.upstreamId })
      .from(upstreamDeviceBindingsTable)
      .where(eq(upstreamDeviceBindingsTable.deviceId, deviceId));
    const affectedUpstreamIds = Array.from(
      new Set((affectedRows as any[]).map((r) => Number(r.upstreamId)))
    );
    if (affectedUpstreamIds.length === 0) {
      return { disabledUpstreamIds: [], affectedUpstreamIds: [] };
    }
    await db
      .delete(upstreamKeySealsTable)
      .where(eq(upstreamKeySealsTable.deviceId, deviceId));
    await db
      .delete(upstreamDeviceBindingsTable)
      .where(eq(upstreamDeviceBindingsTable.deviceId, deviceId));
    const disabledUpstreamIds: number[] = [];
    for (const upstreamId of affectedUpstreamIds) {
      const bindings = await db
        .select({ deviceId: upstreamDeviceBindingsTable.deviceId })
        .from(upstreamDeviceBindingsTable)
        .where(eq(upstreamDeviceBindingsTable.upstreamId, upstreamId));
      const keys = await db
        .select({ id: upstreamKeysTable.id })
        .from(upstreamKeysTable)
        .where(eq(upstreamKeysTable.upstreamId, upstreamId));
      const seals = await db
        .select({ deviceId: upstreamKeySealsTable.deviceId })
        .from(upstreamKeySealsTable)
        .innerJoin(upstreamKeysTable, eq(upstreamKeySealsTable.upstreamKeyId, upstreamKeysTable.id))
        .where(eq(upstreamKeysTable.upstreamId, upstreamId));
      const unrecoverable =
        bindings.length === 0 || (keys.length > 0 && seals.length === 0);
      if (unrecoverable) {
        await db
          .update(upstreamsTable)
          .set({ enabled: 0 })
          .where(eq(upstreamsTable.id, upstreamId));
        disabledUpstreamIds.push(upstreamId);
      }
    }
    return { disabledUpstreamIds, affectedUpstreamIds };
  });
}

// 设备重新配对时公钥变化：旧公钥封密的副本永久失效（等价于该设备解绑）。
// 移除该设备的 seals + bindings；provider 无剩余绑定或无 seal → 停用待重建。
export async function cleanupAfterDeviceKeyChanged(
  deviceId: number
): Promise<{ disabledUpstreamIds: number[]; affectedUpstreamIds: number[] }> {
  await initDatabase();
  return withSkipCache(async () => {
    const sealRows = await db
      .select({ upstreamId: upstreamKeysTable.upstreamId })
      .from(upstreamKeySealsTable)
      .innerJoin(upstreamKeysTable, eq(upstreamKeySealsTable.upstreamKeyId, upstreamKeysTable.id))
      .where(eq(upstreamKeySealsTable.deviceId, deviceId));
    const affected = new Set<number>((sealRows as any[]).map((r) => Number(r.upstreamId)));
    if (affected.size === 0) {
      return { disabledUpstreamIds: [], affectedUpstreamIds: [] };
    }
    await db
      .delete(upstreamKeySealsTable)
      .where(eq(upstreamKeySealsTable.deviceId, deviceId));
    await db
      .delete(upstreamDeviceBindingsTable)
      .where(eq(upstreamDeviceBindingsTable.deviceId, deviceId));
    const affectedUpstreamIds = Array.from(affected);
    const disabledUpstreamIds: number[] = [];
    for (const upstreamId of affectedUpstreamIds) {
      const bindings = await db
        .select({ deviceId: upstreamDeviceBindingsTable.deviceId })
        .from(upstreamDeviceBindingsTable)
        .where(eq(upstreamDeviceBindingsTable.upstreamId, upstreamId));
      const seals = await db
        .select({ deviceId: upstreamKeySealsTable.deviceId })
        .from(upstreamKeySealsTable)
        .innerJoin(upstreamKeysTable, eq(upstreamKeySealsTable.upstreamKeyId, upstreamKeysTable.id))
        .where(eq(upstreamKeysTable.upstreamId, upstreamId));
      if (bindings.length === 0 || seals.length === 0) {
        await db
          .update(upstreamsTable)
          .set({ enabled: 0 })
          .where(eq(upstreamsTable.id, upstreamId));
        disabledUpstreamIds.push(upstreamId);
      }
    }
    return { disabledUpstreamIds, affectedUpstreamIds };
  });
}

// 删除 upstream 时手动清关联（不依赖 SQLite foreign_keys pragma）
export async function deleteUpstreamDeviceOnlyRows(upstreamId: number): Promise<void> {
  await initDatabase();
  await withSkipCache(async () => {
    const keyRows = await db
      .select({ id: upstreamKeysTable.id })
      .from(upstreamKeysTable)
      .where(eq(upstreamKeysTable.upstreamId, upstreamId));
    for (const row of keyRows as any[]) {
      await db
        .delete(upstreamKeySealsTable)
        .where(eq(upstreamKeySealsTable.upstreamKeyId, row.id));
    }
    await db
      .delete(upstreamDeviceBindingsTable)
      .where(eq(upstreamDeviceBindingsTable.upstreamId, upstreamId));
  });
}
