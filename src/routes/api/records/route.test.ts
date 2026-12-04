import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET } from "./route";
import { closeDb, db, initDatabase, tokenRecords, devicesTable } from "@/lib/db";
import {
  setAdminApiKey,
  getTokenEpoch,
  deleteSetting,
  setHiddenProvidersSetting,
} from "@/lib/auth/settings";
import { signSessionToken, keyFingerprint } from "@/lib/auth/session";
import { withSkipCache } from "@/lib/db/cache";

const ORIG_DB = process.env.SQLITE_DATABASE_PATH;
const ORIG_SECRET = process.env.GATEWAY_SECRET;

const ADMIN_KEY = "test-admin-key-123456";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-records-route-"));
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
  });
  await deleteSetting("token_epoch").catch(() => {});
  await deleteSetting("hidden_providers").catch(() => {});
  await setAdminApiKey(ADMIN_KEY);
});

async function makeToken(): Promise<string> {
  const epoch = await getTokenEpoch();
  return signSessionToken(epoch, keyFingerprint(ADMIN_KEY), 60_000);
}

function req(url: string, method: string, body?: unknown, token?: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-api-key": token ?? "",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(res: Response) {
  return (await res.json()) as Record<string, any>;
}

async function insertRecord(overrides: Partial<typeof tokenRecords.$inferInsert> = {}) {
  await withSkipCache(async () => {
    await db.insert(tokenRecords).values({
      model: overrides.model ?? "gpt-4o",
      provider: overrides.provider ?? "openai",
      agent: overrides.agent ?? "test-agent",
      inputTokens: overrides.inputTokens ?? 100,
      outputTokens: overrides.outputTokens ?? 50,
      cacheRead: overrides.cacheRead ?? 0,
      cacheWrite: overrides.cacheWrite ?? 0,
      status: overrides.status ?? null,
      requestModel: overrides.requestModel ?? null,
      userAgent: overrides.userAgent ?? null,
      deviceId: overrides.deviceId ?? null,
      createdAt: overrides.createdAt ?? new Date().toISOString(),
    });
  });
}

async function insertDevice(name: string | null): Promise<number> {
  let id = 0;
  await withSkipCache(async () => {
    const row = await db
      .insert(devicesTable)
      .values({
        fingerprint: `u-${String(name ?? "noid").padEnd(32, "0").slice(0, 32)}`,
        name,
        publicKey: "pk",
      })
      .returning({ id: devicesTable.id });
    id = Number(row[0].id);
  });
  return id;
}

describe("records route", () => {
  it("rejects unauthenticated requests with 401", async () => {
    const res = await GET(req("/api/records", "GET"));
    expect(res.status).toBe(401);
  });

  it("returns providerName as the real provider name when no hidden groups configured, without raw provider field", async () => {
    await insertRecord({ model: "gpt-4o", provider: "openai" });
    const token = await makeToken();
    const res = await json(await GET(req("/api/records", "GET", undefined, token)));

    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(1);
    expect(res.data[0].providerName).toBe("openai");
    expect(res.data[0]).not.toHaveProperty("provider");
    expect(res.data[0].normalizedModel).toBe("gpt-4o");
  });

  it("anonymizes providerName for providers matching hidden groups; others keep real name", async () => {
    await insertRecord({ model: "gpt-4o", provider: "openai" });
    await insertRecord({ model: "my-custom-model", provider: "vendor-x" });
    await withSkipCache(async () => {
      await setHiddenProvidersSetting([
        { name: "CustomA", patterns: ["vendor-*"] },
      ]);
    });

    const token = await makeToken();
    const res = await json(await GET(req("/api/records", "GET", undefined, token)));

    const byModel = new Map(res.data.map((r: any) => [r.model, r]));
    expect(byModel.get("gpt-4o").providerName).toBe("openai");
    expect(byModel.get("my-custom-model").providerName).toBe("CustomA");
    // 响应不含任何原始 provider 名（含被隐藏的）
    expect(res.data.some((r: any) => "provider" in r)).toBe(false);
    expect(res.data.some((r: any) => r.provider === "vendor-x")).toBe(false);
  });

  it("returns status field for each record", async () => {
    await insertRecord({ model: "gpt-4o", provider: "openai", status: null });
    await insertRecord({ model: "gpt-4o-mini", provider: "openai", status: "no_usage" });
    await insertRecord({ model: "o1", provider: "openai", status: "client_aborted" });
    await insertRecord({ model: "o3", provider: "openai", status: "stream_interrupted" });

    const token = await makeToken();
    const res = await json(await GET(req("/api/records", "GET", undefined, token)));

    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(4);
    const byModel = new Map(res.data.map((r: any) => [r.model, r]));
    expect(byModel.get("gpt-4o").status).toBeNull();
    expect(byModel.get("gpt-4o-mini").status).toBe("no_usage");
    expect(byModel.get("o1").status).toBe("client_aborted");
    expect(byModel.get("o3").status).toBe("stream_interrupted");
  });

  it("agent 列返回派生工具名（按 user_agent），vk 名移到 keyName", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)" });
    await insertRecord({ agent: "vk-b", userAgent: "opencode/1.18.14" });
    await insertRecord({ agent: "vk-c" }); // NULL UA → unknown

    const token = await makeToken();
    const res = await json(await GET(req("/api/records", "GET", undefined, token)));

    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(3);
    const byAgent = new Map(res.data.map((r: any) => [r.keyName, r]));
    expect(byAgent.get("vk-a").agent).toBe("claude-code");
    expect(byAgent.get("vk-b").agent).toBe("opencode");
    expect(byAgent.get("vk-c").agent).toBe("unknown");
    // keyName 保留原 agent 列值（vk 名）
    for (const r of res.data) {
      expect(r.keyName).toBeTruthy();
    }
  });

  it("agent 参数按派生工具名反找过滤（user_agent 条件）；未知 agent 400", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)" });
    await insertRecord({ agent: "vk-b", userAgent: "opencode/1.18.14" });
    await insertRecord({ agent: "vk-c" });

    const token = await makeToken();
    const res = await json(
      await GET(req("/api/records?agent=claude-code", "GET", undefined, token))
    );
    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(1);
    expect(res.data[0].keyName).toBe("vk-a");
    expect(res.data[0].agent).toBe("claude-code");

    // unknown 反找 → IS NULL user_agent
    const unknownRes = await json(
      await GET(req("/api/records?agent=unknown", "GET", undefined, token))
    );
    expect(unknownRes.success).toBe(true);
    expect(unknownRes.data).toHaveLength(1);
    expect(unknownRes.data[0].keyName).toBe("vk-c");

    // 未知 agent → 400
    const badRes = await GET(req("/api/records?agent=nonexistent", "GET", undefined, token));
    expect(badRes.status).toBe(400);
    expect((await badRes.json()).error).toBe("Unknown agent: nonexistent");
  });

  it("多选 agent：UA 并集（unknown 与具体 agent 同选）", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)" });
    await insertRecord({ agent: "vk-b", userAgent: "opencode/1.18.14" });
    await insertRecord({ agent: "vk-c" });

    const token = await makeToken();
    const res = await json(
      await GET(req("/api/records?agent=opencode&agent=unknown", "GET", undefined, token))
    );
    expect(res.success).toBe(true);
    expect(res.data.map((r: any) => r.keyName).sort()).toEqual(["vk-b", "vk-c"]);
  });

  it("device / vk 维度筛选：并集 + 未命中 400", async () => {
    const edgeA = await insertDevice("edge-a");
    const edgeB = await insertDevice("edge-b");
    await insertRecord({ agent: "vk-a", deviceId: edgeA, model: "m-a" });
    await insertRecord({ agent: "vk-b", deviceId: edgeB, model: "m-b" });
    await insertRecord({ agent: "vk-a", deviceId: null, model: "m-c" });

    const token = await makeToken();
    const devices = await json(
      await GET(req("/api/records?device=edge-a", "GET", undefined, token))
    );
    expect(devices.success).toBe(true);
    expect(devices.data.map((r: any) => r.model)).toEqual(["m-a"]);

    // 多选 device 取并集
    const bothDevices = await json(
      await GET(req("/api/records?device=edge-a&device=edge-b", "GET", undefined, token))
    );
    expect(bothDevices.data.map((r: any) => r.model).sort()).toEqual(["m-a", "m-b"]);

    // vk 名精确匹配 token_records.agent（与 Key 列同源）
    const vk = await json(await GET(req("/api/records?vk=vk-a", "GET", undefined, token)));
    expect(vk.data.map((r: any) => r.model).sort()).toEqual(["m-a", "m-c"]);
    expect(vk.data.every((r: any) => r.keyName === "vk-a")).toBe(true);

    // device + vk 同时生效（AND）
    const combined = await json(
      await GET(req("/api/records?device=edge-a&vk=vk-b", "GET", undefined, token))
    );
    expect(combined.data).toHaveLength(0);

    const badDevice = await GET(req("/api/records?device=nope", "GET", undefined, token));
    expect(badDevice.status).toBe(400);
    expect((await badDevice.json()).error).toBe("Unknown device: nope");

    const badVk = await GET(req("/api/records?vk=nope", "GET", undefined, token));
    expect(badVk.status).toBe(400);
    expect((await badVk.json()).error).toBe("Unknown key: nope");
  });

  it("多选 provider / model：并集 + 未命名单独 400", async () => {
    await insertRecord({ provider: "openai", model: "gpt-4o" });
    await insertRecord({ provider: "anthropic", model: "claude-sonnet-4" });
    await insertRecord({ provider: "azure", model: "gpt-4o" });

    const token = await makeToken();
    const res = await json(
      await GET(
        req("/api/records?provider=openai&provider=anthropic", "GET", undefined, token)
      )
    );
    expect(res.success).toBe(true);
    expect(res.data.map((r: any) => r.providerName).sort()).toEqual([
      "anthropic",
      "openai",
    ]);

    const models = await json(
      await GET(
        req("/api/records?model=gpt-4o&model=claude-sonnet-4", "GET", undefined, token)
      )
    );
    expect(models.success).toBe(true);
    expect(models.data).toHaveLength(3);

    const bad = await GET(
      req("/api/records?provider=openai&provider=nonexistent", "GET", undefined, token)
    );
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("Unknown provider: nonexistent");
  });
});
