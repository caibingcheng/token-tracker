import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";
import { GET as dashboardGET } from "./route";
import { closeDb, db, initDatabase, tokenRecords, devicesTable } from "@/lib/db";
import {
  setAdminApiKey,
  getTokenEpoch,
  deleteSetting,
  setModelAliasesSetting,
} from "@/lib/auth/settings";
import { signSessionToken, keyFingerprint } from "@/lib/auth/session";
import { withSkipCache } from "@/lib/db/cache";
import { aggregateProviders } from "@/lib/provider-stats";
import { emptyAggregatedCost, type AggregatedCost } from "@/lib/cost-utils";
import type { HiddenProviderGroup } from "@/lib/provider-utils";

interface RowInput {
  group: string;
  model: string;
  provider?: string;
  totalInput: number;
  totalInputCached: number;
  totalInputUncached: number;
  totalOutput: number;
  totalCacheWrite: number;
  count: number;
  cost?: AggregatedCost;
}

function makeRow(overrides: Partial<RowInput> & { provider?: string }): RowInput {
  return {
    group: "2026-08-01",
    model: "gpt-4o",
    totalInput: 1000,
    totalInputCached: 200,
    totalInputUncached: 800,
    totalOutput: 500,
    totalCacheWrite: 0,
    count: 2,
    ...overrides,
  };
}

function makeCost(totalCost: number): AggregatedCost {
  return { ...emptyAggregatedCost(), totalCost };
}

const HIDDEN_GROUPS: HiddenProviderGroup[] = [
  { name: "Provider A", letter: "A", patterns: ["openai"] },
];

describe("aggregateProviders", () => {
  it("按 provider 合并 token 与 count", () => {
    const rows = [
      makeRow({
        provider: "openai",
        group: "2026-08-01",
        totalInput: 100,
        totalInputCached: 30,
        totalOutput: 50,
        count: 3,
      }),
      makeRow({
        provider: "openai",
        group: "2026-08-02",
        totalInput: 200,
        totalInputCached: 60,
        totalOutput: 70,
        count: 4,
      }),
      makeRow({
        provider: "anthropic",
        group: "2026-08-01",
        totalInput: 400,
        totalInputCached: 100,
        totalOutput: 90,
        count: 5,
      }),
    ];
    const result = aggregateProviders(rows, []);
    expect(result).toHaveLength(2);

    const openai = result.find((r) => r.provider === "openai")!;
    expect(openai.totalInput).toBe(300);
    expect(openai.totalInputCached).toBe(90);
    expect(openai.totalOutput).toBe(120);
    expect(openai.count).toBe(7);
    expect(openai.providerName).toBe("openai");

    const anthropic = result.find((r) => r.provider === "anthropic")!;
    expect(anthropic.totalInput).toBe(400);
    expect(anthropic.count).toBe(5);
  });

  it("cost 经 mergeAggregatedCosts 合并", () => {
    const rows = [
      makeRow({ provider: "openai", cost: makeCost(1.5) }),
      makeRow({ provider: "openai", cost: makeCost(2.5) }),
    ];
    const result = aggregateProviders(rows, []);
    expect(result).toHaveLength(1);
    expect(result[0].totalCost).toBe(4);
  });

  it("无 cost 行 totalCost = 0", () => {
    const result = aggregateProviders([makeRow({ provider: "openai" })], []);
    expect(result).toHaveLength(1);
    expect(result[0].totalCost).toBe(0);
  });

  it("遵守 hidden_providers 匿名化并归并同组 provider", () => {
    const rows = [
      makeRow({ provider: "openai" }),
      makeRow({ provider: "anthropic" }),
    ];
    const result = aggregateProviders(rows, HIDDEN_GROUPS);
    // 归并后 provider 字段本身即为组名，与 providerName 一致
    expect(result.find((r) => r.provider === "Provider A")!.providerName).toBe(
      "Provider A"
    );
    expect(result.find((r) => r.provider === "anthropic")!.providerName).toBe(
      "anthropic"
    );
  });

  it("不截断：超过 5 个 provider 全部返回", () => {
    const rows = ["p1", "p2", "p3", "p4", "p5", "p6"].map((provider, i) =>
      makeRow({ provider, totalInput: 100 - i })
    );
    const result = aggregateProviders(rows, []);
    expect(result).toHaveLength(6);
  });

  it("按 totalInput 降序", () => {
    const rows = [
      makeRow({ provider: "a", totalInput: 10 }),
      makeRow({ provider: "b", totalInput: 50 }),
      makeRow({ provider: "c", totalInput: 30 }),
    ];
    const result = aggregateProviders(rows, []);
    expect(result.map((r) => r.provider)).toEqual(["b", "c", "a"]);
  });

  it("provider 缺失回退 unknown", () => {
    const result = aggregateProviders([makeRow({ provider: undefined })], []);
    expect(result).toHaveLength(1);
    expect(result[0].provider).toBe("unknown");
    expect(result[0].providerName).toBe("unknown");
  });

  it("空输入返回空数组", () => {
    expect(aggregateProviders([], [])).toEqual([]);
  });
});

const ORIG_DB = process.env.SQLITE_DATABASE_PATH;
const ORIG_SECRET = process.env.GATEWAY_SECRET;
const ADMIN_KEY = "test-admin-key-123456";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-dashboard-route-"));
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
  await deleteSetting("agent_aliases").catch(() => {});
  await deleteSetting("model_aliases").catch(() => {});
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

// 筛选只作用于 Today + Trends（range ≤ 30d 的 daily/dailyModels/dailyProviders/dailyAgents），
// 全时段的 total 与 365 天 heatmap 不受筛选影响（走归档区），所以筛选断言一律看 daily 汇总。
function sumDaily(json: {
  data: { daily: Array<{ totalInput: number; count: number }> };
}): { totalInput: number; count: number } {
  return json.data.daily.reduce(
    (acc, row) => ({
      totalInput: acc.totalInput + Number(row.totalInput || 0),
      count: acc.count + Number(row.count || 0),
    }),
    { totalInput: 0, count: 0 }
  );
}

describe("dashboard route agent filter（UA 反找）", () => {
  it("未认证 401", async () => {
    const res = await dashboardGET(req("/api/dashboard"));
    expect(res.status).toBe(401);
  });

  it("agent 参数按派生工具名反找：只统计对应 UA 的记录", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)", inputTokens: 100 });
    await insertRecord({ agent: "vk-b", userAgent: "opencode/1.18.14", inputTokens: 300 });
    await insertRecord({ agent: "vk-c", userAgent: null, inputTokens: 500 });

    const token = await makeToken();
    const res = await dashboardGET(req("/api/dashboard?range=30d&agent=claude-code", token));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(sumDaily(json).totalInput).toBe(100);
    expect(sumDaily(json).count).toBe(1);
  });

  it("total 与 heatmap 不受筛选影响（筛选只作用于 Today / Trends）", async () => {
    await insertRecord({ provider: "openai", model: "gpt-4o", inputTokens: 100 });
    await insertRecord({ provider: "anthropic", model: "claude-sonnet-4", inputTokens: 300 });

    const token = await makeToken();
    const res = await dashboardGET(
      req("/api/dashboard?range=30d&provider=openai", token)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    // 全时段总量与热力图恒为全量
    expect(json.data.total[0].totalInput).toBe(400);
    expect(json.data.total[0].count).toBe(2);
    const heatmapInput = (json.data.heatmap as Array<{ totalInput: number }>).reduce(
      (sum, row) => sum + Number(row.totalInput || 0),
      0
    );
    expect(heatmapInput).toBe(400);
    // 区间聚合受筛选
    expect(sumDaily(json).totalInput).toBe(100);
  });

  it("agent=unknown 走 IS NULL user_agent 条件", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)" });
    await insertRecord({ agent: "vk-c", userAgent: null, inputTokens: 500 });

    const token = await makeToken();
    const res = await dashboardGET(req("/api/dashboard?range=30d&agent=unknown", token));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(sumDaily(json).totalInput).toBe(500);
    expect(sumDaily(json).count).toBe(1);
  });

  it("多选 agent：UA 并集（unknown 与具体 agent 同选）", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)", inputTokens: 100 });
    await insertRecord({ agent: "vk-b", userAgent: "opencode/1.18.14", inputTokens: 300 });
    await insertRecord({ agent: "vk-c", userAgent: null, inputTokens: 500 });

    const token = await makeToken();
    const res = await dashboardGET(
      req("/api/dashboard?range=30d&agent=claude-code&agent=unknown", token)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(sumDaily(json).totalInput).toBe(600);
    expect(sumDaily(json).count).toBe(2);
  });

  it("多选 agent 里有未知名字 → 400（列出未命中的名字）", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)" });
    const token = await makeToken();
    const res = await dashboardGET(
      req("/api/dashboard?range=30d&agent=claude-code&agent=nonexistent", token)
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Unknown agent: nonexistent");
  });

  it("device / vk 维度筛选：只统计选中设备 / vk 名", async () => {
    const edgeA = await insertDevice("edge-a");
    const edgeB = await insertDevice("edge-b");
    await insertRecord({ deviceId: edgeA, agent: "vk-a", inputTokens: 100 });
    await insertRecord({ deviceId: edgeB, agent: "vk-b", inputTokens: 300 });
    await insertRecord({ deviceId: null, agent: "vk-a", inputTokens: 500 });

    const token = await makeToken();
    const byDevice = await dashboardGET(req("/api/dashboard?range=30d&device=edge-a", token));
    expect(byDevice.status).toBe(200);
    const deviceJson = await byDevice.json();
    expect(sumDaily(deviceJson).totalInput).toBe(100);
    expect(sumDaily(deviceJson).count).toBe(1);
    // device 维度同样作用于 provider / model / agent 维度统计
    expect(deviceJson.data.topProviders[0].count).toBe(1);

    const byVk = await dashboardGET(req("/api/dashboard?range=30d&vk=vk-a", token));
    expect(byVk.status).toBe(200);
    const vkJson = await byVk.json();
    expect(sumDaily(vkJson).totalInput).toBe(600);
    expect(sumDaily(vkJson).count).toBe(2);

    const bad = await dashboardGET(req("/api/dashboard?range=30d&device=nope", token));
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("Unknown device: nope");

    const badVk = await dashboardGET(req("/api/dashboard?range=30d&vk=nope", token));
    expect(badVk.status).toBe(400);
    expect((await badVk.json()).error).toBe("Unknown key: nope");
  });

  it("多选 provider：并集", async () => {
    await insertRecord({ provider: "openai", model: "gpt-4o", inputTokens: 100 });
    await insertRecord({ provider: "anthropic", model: "claude-sonnet-4", inputTokens: 300 });
    await insertRecord({ provider: "azure", model: "gpt-4o", inputTokens: 500 });

    const token = await makeToken();
    const res = await dashboardGET(
      req("/api/dashboard?range=30d&provider=openai&provider=anthropic", token)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(sumDaily(json).totalInput).toBe(400);
    expect(sumDaily(json).count).toBe(2);
  });

  it("多选 model：并集 + 未命名单独 400", async () => {
    await insertRecord({ provider: "openai", model: "gpt-4o", inputTokens: 100 });
    await insertRecord({ provider: "anthropic", model: "claude-sonnet-4", inputTokens: 300 });

    const token = await makeToken();
    const ok = await dashboardGET(
      req("/api/dashboard?range=30d&model=gpt-4o&model=claude-sonnet-4", token)
    );
    expect(ok.status).toBe(200);
    expect((await ok.json()).data.total[0].totalInput).toBe(400);

    const bad = await dashboardGET(
      req("/api/dashboard?range=30d&model=gpt-4o&model=nonexistent", token)
    );
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("Unknown model: nonexistent");
  });

  it("手动 model alias 下的归一化名可筛选（与 /api/records 一致）", async () => {
    await setModelAliasesSetting([{ name: "my-model", aliases: ["gpt-4o"] }]);
    await insertRecord({ provider: "openai", model: "gpt-4o", inputTokens: 120 });
    await insertRecord({ provider: "anthropic", model: "claude-sonnet-4", inputTokens: 300 });

    const token = await makeToken();
    const res = await dashboardGET(
      req("/api/dashboard?range=30d&model=my-model", token)
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(sumDaily(json).totalInput).toBe(120);
    expect(sumDaily(json).count).toBe(1);
  });

  it("未知 agent → 400", async () => {
    await insertRecord({ agent: "vk-a", userAgent: "claude-cli/2.1.5 (external, cli)" });
    const token = await makeToken();
    const res = await dashboardGET(req("/api/dashboard?range=30d&agent=nonexistent", token));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("Unknown agent: nonexistent");
  });

  it("返回按派生 agent 名聚合的 topAgents / dailyAgents", async () => {
    await insertRecord({ userAgent: "claude-cli/2.1.5 (external, cli)", inputTokens: 100 });
    await insertRecord({ userAgent: "opencode/1.18.14", inputTokens: 300 });
    await insertRecord({ userAgent: null, inputTokens: 500 });

    const token = await makeToken();
    const res = await dashboardGET(req("/api/dashboard?range=30d", token));
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.data.topAgents.map((a: { agent: string }) => a.agent)).toEqual([
      "unknown",
      "opencode",
      "claude-code",
    ]);
    expect(json.data.topAgents[1].totalInput).toBe(300);

    const dailyKeys = Object.keys(json.data.dailyAgents);
    expect(dailyKeys).toHaveLength(1);
    expect(json.data.dailyAgents[dailyKeys[0]].map((a: { agent: string }) => a.agent)).toEqual([
      "unknown",
      "opencode",
      "claude-code",
    ]);
  });
});
