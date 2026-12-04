import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET as devicesGET } from "./route";
import { GET as keysGET } from "../keys/route";
import { closeDb, db, initDatabase, tokenRecords, devicesTable } from "@/lib/db";
import { setAdminApiKey, getTokenEpoch } from "@/lib/auth/settings";
import { signSessionToken, keyFingerprint } from "@/lib/auth/session";
import { withSkipCache } from "@/lib/db/cache";

const ORIG_DB = process.env.SQLITE_DATABASE_PATH;
const ORIG_SECRET = process.env.GATEWAY_SECRET;
const ADMIN_KEY = "test-admin-key-123456";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-devices-route-"));
  process.env.SQLITE_DATABASE_PATH = join(dir, "test.db");
  process.env.GATEWAY_SECRET = "0123456789abcdef0123456789abcdef";
});

afterAll(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  if (ORIG_DB === undefined) delete process.env.SQLITE_DATABASE_PATH;
  else process.env.SQLITE_DATABASE_PATH = ORIG_DB;
  if (ORIG_SECRET === undefined) delete process.env.GATEWAY_SECRET;
  else process.env.GATEWAY_SECRET = ORIG_SECRET;
});

beforeEach(async () => {
  await initDatabase();
  await withSkipCache(async () => {
    await db.delete(tokenRecords);
    await db.delete(devicesTable);
  });
  await setAdminApiKey(ADMIN_KEY);
});

async function makeToken(): Promise<string> {
  const epoch = await getTokenEpoch();
  return signSessionToken(epoch, keyFingerprint(ADMIN_KEY), 60_000);
}

function req(url: string, token?: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method: "GET",
    headers: { "x-api-key": token ?? "" },
  });
}

async function insertDevice(
  fingerprint: string,
  name: string | null
): Promise<number> {
  let id = 0;
  await withSkipCache(async () => {
    const row = await db
      .insert(devicesTable)
      .values({ fingerprint, name, publicKey: "pk" })
      .returning({ id: devicesTable.id });
    id = Number(row[0].id);
  });
  return id;
}

async function insertRecord(overrides: Partial<typeof tokenRecords.$inferInsert>) {
  await withSkipCache(async () => {
    await db.insert(tokenRecords).values({
      model: overrides.model ?? "gpt-4o",
      provider: overrides.provider ?? "openai",
      agent: overrides.agent ?? "vk-a",
      inputTokens: overrides.inputTokens ?? 100,
      outputTokens: overrides.outputTokens ?? 50,
      cacheRead: overrides.cacheRead ?? 0,
      cacheWrite: overrides.cacheWrite ?? 0,
      userAgent: overrides.userAgent ?? null,
      deviceId: overrides.deviceId ?? null,
      createdAt: overrides.createdAt ?? new Date().toISOString(),
    });
  });
}

describe("dimension option routes", () => {
  it("未认证 401", async () => {
    expect((await devicesGET(req("/api/devices"))).status).toBe(401);
    expect((await keysGET(req("/api/keys"))).status).toBe(401);
  });

  it("/api/devices 只列记录里出现过的设备，无名设备回退 fingerprint 前 8 位", async () => {
    const named = await insertDevice("u-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "edge-a");
    const unnamed = await insertDevice("u-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", null);
    await insertDevice("u-cccccccccccccccccccccccccccccccc", "edge-unused");
    await insertRecord({ deviceId: named, model: "m-1" });
    await insertRecord({ deviceId: unnamed, model: "m-2" });

    const token = await makeToken();
    const res = await devicesGET(req("/api/devices", token));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    // fingerprint 带 `u-` 前缀，所以前 8 位是 "u-" + 6 位 hex（与 Records Device 列同口径）
    expect(json.data).toEqual([
      { id: "edge-a", name: "edge-a" },
      { id: "u-bbbbbb", name: "u-bbbbbb" },
    ]);
  });

  it("/api/keys 返回记录里出现过的 vk 名（token_records.agent）", async () => {
    await insertRecord({ agent: "vk-a" });
    await insertRecord({ agent: "remote/laptop/vk-a" });
    await insertRecord({ agent: "vk-b" });

    const token = await makeToken();
    const res = await keysGET(req("/api/keys", token));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.map((row: { name: string }) => row.name)).toEqual([
      "remote/laptop/vk-a",
      "vk-a",
      "vk-b",
    ]);
  });
});
