import { NextResponse } from "next/server";
import { initDatabase } from "@/lib/db";
import { withAuth } from "@/lib/auth/guard";
import { loadDeviceOptions } from "@/lib/dimension-filter";

export const dynamic = "force-dynamic";

/**
 * GET /api/devices
 *
 * device 维度筛选项：记录里出现过的 relay 设备展示名（`devices.name`，
 * 为空时回退 fingerprint 前 8 位，与 Records 表格同口径）。
 * 被删除的设备 device_id 已置 NULL，不会出现在这里。
 *
 * Response: { success: true, data: [{ id, name }] }
 */
export const GET = withAuth(async () => {
  try {
    await initDatabase();
    return NextResponse.json({ success: true, data: await loadDeviceOptions() });
  } catch (error) {
    console.error("Error fetching devices:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch devices" },
      { status: 500 }
    );
  }
});
