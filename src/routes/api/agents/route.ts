import { NextResponse } from "next/server";
import { initDatabase } from "@/lib/db";
import { withAuth } from "@/lib/auth/guard";
import { loadAgentAliases } from "@/lib/auth/settings";
import { resolveAgentName, UNKNOWN_AGENT } from "@/lib/agent-utils";
import { loadUserAgentOptions } from "@/lib/filter-options";

export const dynamic = "force-dynamic";

const UNKNOWN_DISPLAY = "(unknown)";

// Agent 维度：返回派生工具名（按 user_agent 解析，NULL UA → unknown）。

export const GET = withAuth(async () => {
  try {
    await initDatabase();
    // 原始 UA 集合来自筛选缓存（见 lib/filter-options）；派生工具名每次按最新配置算
    const uaRows = await loadUserAgentOptions();
    const aliases = await loadAgentAliases();

    const agentSet = new Set<string>();
    let hasUnknown = false;
    for (const ua of uaRows) {
      const name = resolveAgentName(ua, aliases);
      if (name === UNKNOWN_AGENT) {
        hasUnknown = true;
      } else {
        agentSet.add(name);
      }
    }

    const data = Array.from(agentSet)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({
        id: name,
        name,
      }));
    if (hasUnknown) {
      data.push({ id: UNKNOWN_AGENT, name: UNKNOWN_DISPLAY });
    }

    return NextResponse.json({
      success: true,
      data,
    });
  } catch (error) {
    console.error("Error fetching agents:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to fetch agents",
      },
      { status: 500 }
    );
  }
});