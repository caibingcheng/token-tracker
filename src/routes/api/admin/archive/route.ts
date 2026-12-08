import { NextRequest, NextResponse } from "next/server";
import { withAuth } from "@/lib/auth/guard";
import { getRawClient, initDatabase } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import {
  DEFAULT_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  getArchiveCutoffDay,
  getArchiveRetentionDays,
  runArchivePass,
  setArchiveRetentionDays,
} from "@/lib/stats/archive";
import { toNum } from "@/lib/number-utils";

// 全时段聚合的归档区管理：
//   GET  → 保留天数 / 已校验的归档上界 / 归档天数 / 待重建的脏天
//   PUT  → 改保留天数（写入后下一轮归档按新窗口重算边界）
//   POST → 立即跑一轮归档（首次全量回填也走这里）

export const dynamic = "force-dynamic";

function toStatus() {
  const client = getRawClient();
  const archived = client
    .prepare(
      `SELECT COUNT(*) days, MIN(utc_day) firstDay, MAX(utc_day) lastDay,
              COALESCE(SUM(request_count), 0) requests
         FROM token_daily_total`
    )
    .get() as {
    days: number;
    firstDay: string | null;
    lastDay: string | null;
    requests: number;
  };
  const dirty = client
    .prepare(`SELECT COUNT(*) days FROM archive_dirty`)
    .get() as { days: number };
  const pending = client
    .prepare(
      `SELECT COUNT(*) rows FROM token_records WHERE id > (
         SELECT COALESCE(CAST(value AS INTEGER), 0) FROM settings WHERE key = 'archive_last_seen_id'
       )`
    )
    .get() as { rows: number };
  return {
    archivedDays: toNum(archived.days),
    firstArchivedDay: archived.firstDay,
    lastArchivedDay: archived.lastDay,
    archivedRequests: toNum(archived.requests),
    dirtyDays: toNum(dirty.days),
    pendingRows: toNum(pending.rows),
  };
}

export const GET = withAuth(async () => {
  try {
    await initDatabase();
    return NextResponse.json({
      success: true,
      data: {
        retentionDays: await getArchiveRetentionDays(),
        defaultRetentionDays: DEFAULT_RETENTION_DAYS,
        minRetentionDays: MIN_RETENTION_DAYS,
        cutoffDay: await getArchiveCutoffDay(),
        ...toStatus(),
      },
    });
  } catch (error) {
    console.error("Archive status error:", error);
    return NextResponse.json(
      { success: false, error: "Failed to read archive status" },
      { status: 500 }
    );
  }
});

export const PUT = withAuth(async (request: NextRequest) => {
  return withSkipCache(async () => {
    try {
      await initDatabase();
      let body: Record<string, unknown>;
      try {
        body = await request.json();
      } catch {
        return NextResponse.json(
          { success: false, error: "Invalid JSON body" },
          { status: 400 }
        );
      }
      const raw = Number(body.retentionDays);
      if (!Number.isFinite(raw) || raw < MIN_RETENTION_DAYS) {
        return NextResponse.json(
          {
            success: false,
            error: `retentionDays must be an integer >= ${MIN_RETENTION_DAYS} (the hourly chart and latency stats read raw rows only)`,
          },
          { status: 400 }
        );
      }
      const retentionDays = await setArchiveRetentionDays(raw);
      return NextResponse.json({ success: true, data: { retentionDays } });
    } catch (error) {
      console.error("Archive setting error:", error);
      return NextResponse.json(
        { success: false, error: "Failed to update archive setting" },
        { status: 500 }
      );
    }
  });
});

export const POST = withAuth(async () => {
  return withSkipCache(async () => {
    try {
      const result = await runArchivePass();
      return NextResponse.json({
        success: true,
        data: { ...result, ...toStatus() },
      });
    } catch (error) {
      console.error("Archive run error:", error);
      return NextResponse.json(
        { success: false, error: "Failed to run archive" },
        { status: 500 }
      );
    }
  });
});
