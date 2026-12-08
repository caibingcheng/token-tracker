import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDb, db, initDatabase, tokenRecords } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import { deleteSetting, getSetting } from "@/lib/auth/settings";
import {
  getArchiveCutoffDay,
  getArchiveRetentionDays,
  queryGlobalDaily,
  queryGlobalTotal,
  markArchiveDayDirty,
  requestArchivePass,
  runArchivePass,
  setArchiveRetentionDays,
  shiftDayKey,
} from "./archive";

const ORIG_DB = process.env.SQLITE_DATABASE_PATH;
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tt-archive-"));
  process.env.SQLITE_DATABASE_PATH = join(dir, "test.db");
});

afterAll(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
  if (ORIG_DB === undefined) delete process.env.SQLITE_DATABASE_PATH;
  else process.env.SQLITE_DATABASE_PATH = ORIG_DB;
});

async function insertAt(
  iso: string,
  values: { input?: number; cacheRead?: number; output?: number; provider?: string }
): Promise<void> {
  await withSkipCache(async () => {
    await db.insert(tokenRecords).values({
      model: "gpt-4o",
      provider: values.provider ?? "openai",
      agent: "vk-a",
      inputTokens: values.input ?? 100,
      outputTokens: values.output ?? 10,
      cacheRead: values.cacheRead ?? 0,
      cacheWrite: 0,
      createdAt: iso,
    });
  });
}

const NOW = new Date("2026-06-01T12:00:00.000Z");

function daysAgo(n: number): string {
  return shiftDayKey("2026-06-01", -n);
}

beforeEach(async () => {
  await initDatabase();
  await withSkipCache(async () => {
    await db.delete(tokenRecords);
    const client = (await import("@/lib/db")).getRawClient();
    client.exec(
      "DELETE FROM token_daily_total; DELETE FROM archive_days; DELETE FROM archive_dirty;"
    );
  });
  await deleteSetting("archive_retention_days");
  await deleteSetting("archive_cutoff_day");
  await deleteSetting("archive_last_seen_id");
});

describe("archive pass", () => {
  it("把 cutoff 之前的整天折叠成日聚合，总量与原始明细一致", async () => {
    await insertAt(`${daysAgo(100)}T03:00:00.000Z`, { input: 100, cacheRead: 20, output: 5 });
    await insertAt(`${daysAgo(100)}T18:00:00.000Z`, { input: 50, cacheRead: 0, output: 7 });
    await insertAt(`${daysAgo(60)}T10:00:00.000Z`, { input: 200, cacheRead: 40, output: 9 });
    await insertAt(`${daysAgo(2)}T10:00:00.000Z`, { input: 300, cacheRead: 0, output: 11 });

    const before = await queryGlobalTotal();
    const result = await runArchivePass(NOW);

    expect(result.skipped).toBe(false);
    // 默认保留 45 天 → cutoff = 2026-06-01 - 45 = 2026-04-17
    expect(result.cutoffDay).toBe(shiftDayKey("2026-06-01", -45));
    expect(await getArchiveCutoffDay()).toBe(shiftDayKey("2026-06-01", -45));

    const after = await queryGlobalTotal();
    expect(after).toMatchObject({
      totalInputUncached: before.totalInputUncached,
      totalInputCached: before.totalInputCached,
      totalInput: before.totalInput,
      totalOutput: before.totalOutput,
      count: before.count,
    });
    // 归档区只覆盖 cutoff 之前的天：60/100 天前进入归档，2 天前留在 raw
    const days = await queryGlobalDaily(365, 0);
    const archived = days.filter((d) => d.group < (result.cutoffDay as string));
    expect(archived.map((d) => d.group)).toEqual([daysAgo(100), daysAgo(60)]);
    expect(archived.reduce((s, d) => s + d.totalInput, 0)).toBe(410);
  });

  it("重复执行幂等（不会把同一天累加两遍）", async () => {
    await insertAt(`${daysAgo(90)}T01:00:00.000Z`, { input: 123 });
    await runArchivePass(NOW);
    const first = await queryGlobalTotal();
    await runArchivePass(NOW);
    const second = await queryGlobalTotal();
    expect(second.count).toBe(first.count);
    expect(second.totalInput).toBe(first.totalInput);
    expect(second.totalInput).toBe(123);
  });

  it("迟到写入落到已归档的天：下一次归档整日重建（而不是重复累加）", async () => {
    await insertAt(`${daysAgo(90)}T01:00:00.000Z`, { input: 100 });
    await runArchivePass(NOW);
    // 模拟 B 端 epoch 重置后重推的历史记录（id 更大、created_at 更旧）
    await insertAt(`${daysAgo(90)}T05:00:00.000Z`, { input: 40 });
    const pass = await runArchivePass(NOW);
    expect(pass.rebuiltDays).toBeGreaterThanOrEqual(1);
    const total = await queryGlobalTotal();
    expect(total.totalInputUncached).toBe(140);
    expect(total.count).toBe(2);
  });

  it("保留天数调大（cutoff 提前）时裁掉窗口内的归档行，总量仍正确", async () => {
    await insertAt(`${daysAgo(70)}T01:00:00.000Z`, { input: 100 });
    await insertAt(`${daysAgo(50)}T01:00:00.000Z`, { input: 200 });
    await runArchivePass(NOW);
    expect(await getArchiveCutoffDay()).toBe(shiftDayKey("2026-06-01", -45));

    await setArchiveRetentionDays(200);
    const pass = await runArchivePass(NOW);
    // cutoff 提前到 2025-11-13，两个已归档天都落回 raw 窗口
    expect(pass.cutoffDay).toBe(shiftDayKey("2026-06-01", -200));
    expect(pass.trimmedDays).toBe(2);
    const total = await queryGlobalTotal();
    expect(total.totalInputUncached).toBe(300);
  });

  it("保留天数不接受小于 31 的值", async () => {
    expect(await setArchiveRetentionDays(10)).toBe(31);
    expect(await getArchiveRetentionDays()).toBe(31);
  });

  it("没有新数据时不重建任何天", async () => {
    await insertAt(`${daysAgo(90)}T01:00:00.000Z`, { input: 100 });
    await runArchivePass(NOW);
    const second = await runArchivePass(NOW);
    expect(second.rebuiltDays).toBe(0);
    expect(second.failedDays).toBe(0);
  });

  it("归档表不残留 >= cutoff 的行（成功路径不变量，回退路径见下一条）", async () => {
    await insertAt(`${daysAgo(70)}T01:00:00.000Z`, { input: 100 });
    await insertAt(`${daysAgo(50)}T01:00:00.000Z`, { input: 200 });
    await runArchivePass(NOW);

    // 调大 → 调回：两次都在跑完的 pass 里推进 cutoff，期间不许留下
    // `utc_day >= cutoff` 的归档行（旧实现先 trim 后写 cutoff，崩溃窗口里这段少计）
    await setArchiveRetentionDays(200);
    await runArchivePass(NOW);
    await setArchiveRetentionDays(45);
    await runArchivePass(NOW);

    const cutoff = await getArchiveCutoffDay();
    expect(cutoff).toBe(shiftDayKey("2026-06-01", -45));
    const { getRawClient } = await import("@/lib/db");
    const client = getRawClient();
    const staleDaily = client
      .prepare("SELECT COUNT(*) c FROM token_daily_total WHERE utc_day >= ?")
      .get(cutoff) as { c: number };
    const staleDays = client
      .prepare("SELECT COUNT(*) c FROM archive_days WHERE utc_day >= ?")
      .get(cutoff) as { c: number };
    expect(staleDaily.c).toBe(0);
    expect(staleDays.c).toBe(0);
    // 两个老天被重新归档，没有在 trim 中被误删
    const kept = client
      .prepare("SELECT COUNT(*) c FROM token_daily_total")
      .get() as { c: number };
    expect(kept.c).toBe(2);
    expect((await queryGlobalTotal()).totalInputUncached).toBe(300);
  });

  it("校验失败回退：cutoff 退到最早失败天，且不残留 >= cutoff 的归档行", async () => {
    const failingDay = daysAgo(90);
    const okDay = daysAgo(80);
    await insertAt(`${failingDay}T01:00:00.000Z`, { input: 100 });
    await insertAt(`${okDay}T01:00:00.000Z`, { input: 200 });

    // 用触发器把落库值改错，让 rebuildDay 的读回校验失败（模拟某天重建失败）
    const { getRawClient } = await import("@/lib/db");
    const client = getRawClient();
    client.exec(`CREATE TRIGGER tt_corrupt_archive AFTER INSERT ON token_daily_total
                 WHEN NEW.utc_day = '${failingDay}'
                 BEGIN UPDATE token_daily_total SET input = input + 1 WHERE utc_day = NEW.utc_day; END;`);
    try {
      const pass = await runArchivePass(NOW);
      expect(pass.failedDays).toBe(1);
      // 回退到最早失败那天（而不是窗口边界 cutoffDay）
      expect(pass.cutoffDay).toBe(failingDay);
      expect(await getArchiveCutoffDay()).toBe(failingDay);
      // okDay 已重建成功、但 >= 新 cutoff 看不到 —— 必须被 trim 清掉，不能留成垃圾行。
      // （trim 下界若误用 cutoffDay，这里会剩 1 行）
      const stale = client
        .prepare("SELECT COUNT(*) c FROM token_daily_total WHERE utc_day >= ?")
        .get(failingDay) as { c: number };
      expect(stale.c).toBe(0);
      // 两天的数据都仍在：都退化给 raw 提供
      expect((await queryGlobalTotal()).totalInputUncached).toBe(300);
    } finally {
      client.exec("DROP TRIGGER IF EXISTS tt_corrupt_archive");
    }
  });

  it("本地日热力图：近期走 raw（本地日）、归档段走 UTC 日，合计等于全量", async () => {
    await insertAt(`${daysAgo(100)}T23:30:00.000Z`, { input: 70 });
    await insertAt(`${daysAgo(3)}T01:00:00.000Z`, { input: 30 });
    await runArchivePass(NOW);

    // UTC+8（getTimezoneOffset = -480）：2026-02-21T23:30Z 属于本地日 02-22
    const days = await queryGlobalDaily(365, -480);
    expect(days.find((d) => d.group === daysAgo(3))?.totalInput).toBe(30);
    // 归档段键是 UTC 日
    expect(days.find((d) => d.group === daysAgo(100))?.totalInput).toBe(70);
    expect(days.reduce((s, d) => s + d.totalInput, 0)).toBe(100);
  });

  it("删行后标脏重建：归档区跟随 raw 减少（否则删了会永久多算）", async () => {
    await insertAt(`${daysAgo(90)}T01:00:00.000Z`, { input: 100 });
    await insertAt(`${daysAgo(90)}T02:00:00.000Z`, { input: 60 });
    await runArchivePass(NOW);
    expect((await queryGlobalTotal()).totalInputUncached).toBe(160);

    // 模拟 deleteRecords：删掉一条旧行（id 不变，水位发现不了）
    await withSkipCache(async () => {
      const { getRawClient } = await import("@/lib/db");
      getRawClient()
        .prepare("DELETE FROM token_records WHERE input_tokens = 60")
        .run();
    });
    await markArchiveDayDirty(daysAgo(90), "test delete");
    await runArchivePass(NOW);

    const total = await queryGlobalTotal();
    expect(total.totalInputUncached).toBe(100);
    expect(total.count).toBe(1);
  });

  it("requestArchivePass：迟到补推后立即重建，不等下一轮调度", async () => {
    await insertAt(`${daysAgo(90)}T01:00:00.000Z`, { input: 100 });
    await runArchivePass(NOW);
    expect((await queryGlobalTotal()).totalInputUncached).toBe(100);

    // 模拟 remote ingest 补推一条旧记录（新 id、旧 created_at）
    await insertAt(`${daysAgo(90)}T04:00:00.000Z`, { input: 25 });
    requestArchivePass("test");

    // fire-and-forget：轮询到重建完成（跳过查询缓存）
    let total = 0;
    for (let i = 0; i < 100; i++) {
      total = (await withSkipCache(() => queryGlobalTotal())).totalInputUncached;
      if (total === 125) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(total).toBe(125);
  });

  it("保留窗口前移：刚退出窗口的那一天会被归档（否则每天丢一天）", async () => {
    const day1 = new Date("2026-06-01T12:00:00.000Z");
    const day2 = new Date("2026-06-02T12:00:00.000Z");
    // 2026-04-17 = cutoff(day1)：day1 时还在窗口内（由 raw 服务），day2 时退出窗口
    await insertAt("2026-04-17T05:00:00.000Z", { input: 500 });
    await insertAt(`${daysAgo(90)}T05:00:00.000Z`, { input: 100 });

    const r1 = await runArchivePass(day1);
    expect(r1.cutoffDay).toBe("2026-04-17");
    expect((await queryGlobalTotal()).totalInputUncached).toBe(600);

    const r2 = await runArchivePass(day2);
    expect(r2.cutoffDay).toBe("2026-04-18");
    // 04-17 退出窗口后必须从 raw 折叠进归档，总量不能变
    const total = await queryGlobalTotal();
    expect(total.totalInputUncached).toBe(600);
    expect(total.count).toBe(2);
  });

  it("UTC 以西时区（tzOffset > 0）：边界天不会被 raw 段覆盖掉", async () => {
    await insertAt("2026-04-16T10:00:00.000Z", { input: 100 }); // < cutoff → 归档
    await insertAt("2026-04-17T00:30:00.000Z", { input: 20 }); // >= cutoff → raw；本地日仍是 04-16
    await runArchivePass(NOW);

    const days = await queryGlobalDaily(365, 480); // UTC-8
    expect(days.reduce((s, d) => s + d.totalInput, 0)).toBe(120);
    expect(days.find((d) => d.group === "2026-04-16")?.totalInput).toBe(120);
  });

  it("整天 raw 被删：归档行跟着清掉，不留幻影", async () => {
    await insertAt(`${daysAgo(90)}T01:00:00.000Z`, { input: 160 });
    await runArchivePass(NOW);
    expect((await queryGlobalTotal()).totalInputUncached).toBe(160);

    await withSkipCache(async () => {
      const { getRawClient } = await import("@/lib/db");
      getRawClient().prepare("DELETE FROM token_records").run();
    });
    await markArchiveDayDirty(daysAgo(90), "test whole-day delete");
    await runArchivePass(NOW);

    const total = await queryGlobalTotal();
    expect(total.totalInputUncached).toBe(0);
    expect(total.count).toBe(0);
  });

  it("watermark 只推进到本轮开始时的 max(id)", async () => {
    await insertAt(`${daysAgo(90)}T01:00:00.000Z`, { input: 10 });
    await runArchivePass(NOW);
    const seen = Number(await getSetting("archive_last_seen_id"));
    expect(seen).toBeGreaterThan(0);
    await insertAt(`${daysAgo(91)}T01:00:00.000Z`, { input: 20 });
    await runArchivePass(NOW);
    expect(Number(await getSetting("archive_last_seen_id"))).toBeGreaterThan(seen);
    expect((await queryGlobalTotal()).totalInputUncached).toBe(30);
  });
});
