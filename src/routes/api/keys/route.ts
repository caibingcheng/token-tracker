import { NextResponse } from "next/server";
import { initDatabase } from "@/lib/db";
import { withAuth } from "@/lib/auth/guard";
import { loadVkOptions } from "@/lib/dimension-filter";

export const dynamic = "force-dynamic";

/**
 * GET /api/keys
 *
 * vk 维度筛选项：记录里出现过的 vk 名（= `token_records.agent` 的去重值，
 * 与 Records 页 Key 列同源；sync 推送来源带 `remote/{instance}/` 前缀）。
 *
 * Response: { success: true, data: [{ id, name }] }
 */
export const GET = withAuth(async () => {
  await initDatabase();
  try {
    return NextResponse.json({ success: true, data: await loadVkOptions() });
  } catch (error) {
    console.error("Error fetching keys:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch keys" },
      { status: 500 }
    );
  }
});
