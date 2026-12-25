// device-only provider 绑定/封密数据层测试：只有绑定设备能解封；设备清空后停用待重建。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import {
  closeDb,
  db,
  devicesTable,
  initDatabase,
  upstreamDeviceBindingsTable,
  upstreamKeySealsTable,
  upstreamKeysTable,
  upstreamsTable,
} from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import { generateDeviceKeypair, openDeviceKey } from "@/lib/gateway/lease";
import {
  cleanupAfterDeviceRemoved,
  getBoundDevices,
  insertDeviceOnlyKey,
  isDeviceOnlyUnrecoverable,
  loadSealedKeysForDevice,
  replaceDeviceOnlyKeys,
  setBindings,
} from "./upstream-bindings";

const ORIG_DB = process.env.SQLITE_DATABASE_PATH;
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-device-only-bindings-"));
  process.env.SQLITE_DATABASE_PATH = join(dir, "test.db");
});

afterAll(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  if (ORIG_DB === undefined) delete process.env.SQLITE_DATABASE_PATH;
  else process.env.SQLITE_DATABASE_PATH = ORIG_DB;
});

beforeEach(async () => {
  await initDatabase();
  await withSkipCache(async () => {
    await db.delete(upstreamKeySealsTable);
    await db.delete(upstreamDeviceBindingsTable);
    await db.delete(upstreamKeysTable);
    await db.delete(upstreamsTable);
    await db.delete(devicesTable);
  });
});

async function seedDevice(fingerprint: string, name: string) {
  const kp = generateDeviceKeypair();
  const rows = await withSkipCache(async () =>
    db
      .insert(devicesTable)
      .values({
        fingerprint,
        name,
        publicKey: kp.publicKey,
        createdAt: new Date().toISOString(),
      })
      .returning({ id: devicesTable.id })
  );
  return {
    id: Number(rows[0]!.id),
    privateKeyPem: kp.privateKeyPem,
    publicKey: kp.publicKey,
    fingerprint,
  };
}

async function seedDeviceOnlyUpstream(name: string) {
  const rows = await withSkipCache(async () =>
    db
      .insert(upstreamsTable)
      .values({
        name,
        protocol: "openai",
        baseUrl: "https://device-only.example.com/v1",
        enabledModels: '["gpt-a"]',
        priority: 1,
        enabled: 1,
        deviceOnly: 1,
      })
      .returning({ id: upstreamsTable.id })
  );
  return Number(rows[0]!.id);
}

describe("device-only provider bindings & sealed keys", () => {
  it("keys 只封给绑定设备：绑定设备能解封，其他设备拿不到也能解不开", async () => {
    const devA = await seedDevice(`u-${"a".repeat(32)}`, "dev-a");
    const devB = await seedDevice(`u-${"b".repeat(32)}`, "dev-b");
    const upstreamId = await seedDeviceOnlyUpstream("device-only-provider");
    await setBindings(upstreamId, [devA.id]);

    const created = await insertDeviceOnlyKey(upstreamId, "sk-secret-1", true, [
      { id: devA.id, publicKey: devA.publicKey, name: "dev-a", fingerprint: devA.fingerprint },
    ]);
    expect(created.id).toBeGreaterThan(0);

    const sealedForA = await loadSealedKeysForDevice(upstreamId, devA.id);
    expect(sealedForA).toHaveLength(1);
    expect(
      openDeviceKey(sealedForA[0]!.seal, devA.privateKeyPem, {
        upstreamId,
        keyId: sealedForA[0]!.id,
      })
    ).toBe("sk-secret-1");
    expect(openDeviceKey(sealedForA[0]!.seal, devB.privateKeyPem, {
      upstreamId,
      keyId: sealedForA[0]!.id,
    })).toBeNull();
    // 未绑定设备看不到任何可解封 key
    expect(await loadSealedKeysForDevice(upstreamId, devB.id)).toEqual([]);
  });

  it("新增绑定设备重输 keys：替换后新旧设备各有封密；移除一台后另一台仍可用，最后一台移除则停用", async () => {
    const devA = await seedDevice(`u-${"a".repeat(32)}`, "dev-a");
    const devB = await seedDevice(`u-${"b".repeat(32)}`, "dev-b");
    const upstreamId = await seedDeviceOnlyUpstream("device-only-provider");
    await setBindings(upstreamId, [devA.id]);
    const created = await insertDeviceOnlyKey(upstreamId, "sk-old", true, [
      { id: devA.id, publicKey: devA.publicKey, name: null, fingerprint: `u-${"a".repeat(32)}` },
    ]);

    // 新增设备：整体替换 keys 并为所有绑定设备封密
    const devices = await getBoundDevices(upstreamId);
    expect(devices.map((d) => d.id)).toEqual([devA.id]);
    const both = [
      { id: devA.id, publicKey: devA.publicKey, name: null, fingerprint: `u-${"a".repeat(32)}` },
      { id: devB.id, publicKey: devB.publicKey, name: null, fingerprint: `u-${"b".repeat(32)}` },
    ];
    await replaceDeviceOnlyKeys(upstreamId, [{ apiKey: "sk-new", enabled: true }], both);
    await setBindings(upstreamId, [devA.id, devB.id]);

    const keysA = await loadSealedKeysForDevice(upstreamId, devA.id);
    const keysB = await loadSealedKeysForDevice(upstreamId, devB.id);
    expect(keysA).toHaveLength(1);
    expect(keysB).toHaveLength(1);
    expect(keysA[0]!.id).not.toBe(created.id);
    expect(openDeviceKey(keysB[0]!.seal, devB.privateKeyPem, {
      upstreamId,
      keyId: keysB[0]!.id,
    })).toBe("sk-new");

    // 移除一台：provider 仍可用
    await cleanupAfterDeviceRemoved(devA.id);
    expect(await isDeviceOnlyUnrecoverable(upstreamId)).toBe(false);
    expect((await getBoundDevices(upstreamId)).map((d) => d.id)).toEqual([devB.id]);
    expect(await loadSealedKeysForDevice(upstreamId, devA.id)).toEqual([]);
    expect(await loadSealedKeysForDevice(upstreamId, devB.id)).toHaveLength(1);

    // 移除最后一台：provider 被停用且进入不可恢复
    const res = await cleanupAfterDeviceRemoved(devB.id);
    expect(res.disabledUpstreamIds).toEqual([upstreamId]);
    expect(await isDeviceOnlyUnrecoverable(upstreamId)).toBe(true);
    const rows = await withSkipCache(async () =>
      db
        .select({ enabled: upstreamsTable.enabled })
        .from(upstreamsTable)
        .where(eq(upstreamsTable.id, upstreamId))
    );
    expect(rows[0]!.enabled).toBe(0);
  });
});
