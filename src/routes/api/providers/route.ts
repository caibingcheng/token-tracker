import { NextResponse } from "next/server";
import { initDatabase } from "@/lib/db";
import { withAuth } from "@/lib/auth/guard";
import { loadProviderOptions } from "@/lib/filter-options";

export const dynamic = "force-dynamic";
import { anonymizeProvider, loadHiddenProviderGroups } from "@/lib/provider-utils";

/**
 * GET /api/providers
 *
 * Returns a list of all unique providers in the database,
 * anonymized to "Provider A", "Provider B", etc. per hidden provider groups.
 *
 * Response format:
 * {
 *   success: true,
 *   data: [
 *     { id: "Provider A", name: "Provider A" },
 *     { id: "google", name: "google" }
 *   ]
 * }
 */
export const GET = withAuth(async () => {
  try {
    await initDatabase();
    const groups = await loadHiddenProviderGroups();

    // 去重值来自筛选缓存（见 lib/filter-options）；匿名化仍然每次按最新配置计算
    const allProviderNames = await loadProviderOptions();

    const anonymizedList = allProviderNames.map((realName) => {
      const displayName = anonymizeProvider(realName, allProviderNames, groups);
      return {
        id: displayName,
        name: displayName,
      };
    });

    // Sort alphabetically by display name for consistent ordering
    anonymizedList.sort((a, b) => a.name.localeCompare(b.name));

    // Deduplicate: multiple real providers may map to the same anonymized name
    const seen = new Set<string>();
    const uniqueList = anonymizedList.filter((item) => {
      if (seen.has(item.name)) return false;
      seen.add(item.name);
      return true;
    });

    const data = uniqueList;

    return NextResponse.json({
      success: true,
      data,
    });
  } catch (error) {
    console.error("Error fetching providers:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to fetch providers",
      },
      { status: 500 }
    );
  }
});
