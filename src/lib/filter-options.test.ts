import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDb, db, initDatabase, tokenRecords } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import {
  invalidateFilterOptionCaches,
  loadKeyDimensionOptions,
  loadModelDimensionOptions,
  loadProviderOptions,
  loadUserAgentOptions,
  noteRecordValues,
} from "./filter-options";

const ORIG_DB = process.env.SQLITE_DATABASE_PATH;
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-filter-options-"));
  process.env.SQLITE_DATABASE_PATH = join(dir, "test.db");
});

afterAll(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  if (ORIG_DB === undefined) delete process.env.SQLITE_DATABASE_PATH;
  else process.env.SQLITE_DATABASE_PATH = ORIG_DB;
});

async function insert(overrides: Partial<typeof tokenRecords.$inferInsert> = {}) {
  await withSkipCache(async () => {
    await db.insert(tokenRecords).values({
      model: overrides.model ?? "gpt-4o",
      provider: overrides.provider ?? "openai",
      agent: overrides.agent ?? "vk-a",
      inputTokens: 1,
      outputTokens: 1,
      cacheRead: 0,
      cacheWrite: 0,
      userAgent: "userAgent" in overrides ? (overrides.userAgent ?? null) : "claude-cli/2.1.5",
    });
  });
}

beforeEach(async () => {
  await initDatabase();
  await withSkipCache(async () => {
    await db.delete(tokenRecords);
  });
  invalidateFilterOptionCaches();
});

describe("filter options cache", () => {
  it("首次读库、后续命中缓存（新行不写 noteRecordValues 时看不到）", async () => {
    await insert({ provider: "openai" });
    expect(await loadProviderOptions()).toEqual(["openai"]);

    // 直接插库、不走写路径钩子 → 缓存仍然返回旧值
    await insert({ provider: "anthropic" });
    expect(await loadProviderOptions()).toEqual(["openai"]);

    // 写路径钩子报告新值 → 立即失效
    noteRecordValues({ provider: "anthropic" });
    expect((await loadProviderOptions()).sort()).toEqual(["anthropic", "openai"]);
  });

  it("已知值不触发失效（避免每条记录都重扫）", async () => {
    await insert({ provider: "openai" });
    const first = await loadProviderOptions();
    const same = await loadProviderOptions();
    expect(same).toBe(first); // 同一个数组引用 = 命中缓存，没有重新查库

    noteRecordValues({ provider: "openai" });
    expect(await loadProviderOptions()).toBe(first);
  });

  it("model 维度按 (provider, model) 判新", async () => {
    await insert({ provider: "openai", model: "gpt-4o" });
    await loadModelDimensionOptions();

    // 同名 model 换 provider 也算新组合
    await insert({ provider: "azure", model: "gpt-4o" });
    noteRecordValues({ provider: "azure", model: "gpt-4o" });
    const rows = await loadModelDimensionOptions();
    expect(rows.map((r) => `${r.provider}/${r.model}`).sort()).toEqual([
      "azure/gpt-4o",
      "openai/gpt-4o",
    ]);
  });

  it("agent 维度：NULL UA 也参与判新", async () => {
    await insert({ userAgent: "claude-cli/2.1.5" });
    expect(await loadUserAgentOptions()).toEqual(["claude-cli/2.1.5"]);

    await insert({ userAgent: null });
    noteRecordValues({ userAgent: null });
    expect((await loadUserAgentOptions()).length).toBe(2);
    expect(await loadUserAgentOptions()).toContain(null);
  });

  it("key 维度（agent 列）", async () => {
    await insert({ agent: "vk-a" });
    expect(await loadKeyDimensionOptions()).toEqual(["vk-a"]);

    await insert({ agent: "remote/b/vk-a" });
    noteRecordValues({ agent: "remote/b/vk-a" });
    expect((await loadKeyDimensionOptions()).sort()).toEqual([
      "remote/b/vk-a",
      "vk-a",
    ]);
  });

  it("invalidateFilterOptionCaches 全清（删记录后使用）", async () => {
    await insert({ provider: "openai" });
    await loadProviderOptions();
    await withSkipCache(async () => {
      await db.delete(tokenRecords);
    });
    invalidateFilterOptionCaches();
    expect(await loadProviderOptions()).toEqual([]);
  });
});
