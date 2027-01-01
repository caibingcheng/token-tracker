import { NextResponse } from "next/server";
import { initDatabase } from "@/lib/db";
import { withAuth } from "@/lib/auth/guard";
import { loadKeyDimensionOptions } from "@/lib/filter-options";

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
  try {
    await initDatabase();
    // 去重值来自筛选缓存（见 lib/filter-options）
    const names = (await loadKeyDimensionOptions())
      .slice()
      .sort((a, b) => a.localeCompare(b));
    return NextResponse.json({
      success: true,
      data: names.map((name) => ({ id: name, name })),
    });
  } catch (error) {
    console.error("Error fetching keys:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch keys" },
      { status: 500 }
    );
  }
});
