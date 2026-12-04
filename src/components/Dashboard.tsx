"use client";

import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import StatsCards, { Stats } from "./StatsCards";
import DailyUsageChart, {
  AgentStat,
  DailyData,
  LatencyModelStat,
  LatencyDayStat,
  ProviderStat,
  RANGE_OPTIONS,
} from "./DailyUsageChart";
import TodayOverview, { TodayData } from "./TodayOverview";
import MobileSummary from "./MobileSummary";
import PriceSimulatorModal from "./PriceSimulatorModal";
import UsageHeatmap, { HeatmapData } from "./UsageHeatmap";
import { getClientTimezoneOffsetMinutes } from "@/lib/timezone-utils";
import { apiFetch } from "@/lib/client/api-client";
import { useSidebarActions, NumberFormatToggle } from "./AppSidebar";
import MultiSelect from "./MultiSelect";

interface ModelStat {
  group: string;
  canonicalId: string;
  displayName: string;
  totalInput: number;
  totalOutput: number;
  totalInputCached: number;
  totalInputUncached: number;
  totalCacheWrite: number;
  count: number;
  totalCost: number;
  costPerMillionTokens: number;
  costPerMillionInput: number;
  costPerMillionCacheRead: number;
  costPerMillionCacheWrite: number;
  costPerMillionOutput: number;
}

const DAILY_RANGE_OPTIONS = [3, 7, 14, 30];

// 多选筛选里恰好选了一个时把该值当默认值传下去，多选/未选时退回 "all"
function singleSelection(values: string[]): string {
  return values.length === 1 ? values[0] : "all";
}

function formatTimeAgo(date: Date | null): string {
  if (!date) return "Never";
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

interface DashboardProps {
  priceUpdateTime?: React.ReactNode;
}

export default function Dashboard({ priceUpdateTime }: DashboardProps) {
  const { setSidebarActions } = useSidebarActions();
  const [stats, setStats] = useState<Stats | null>(null);
  const [topModels, setTopModels] = useState<ModelStat[]>([]);
  const [totalTopModels, setTotalTopModels] = useState<ModelStat[]>([]);
  const [todayTopModels, setTodayTopModels] = useState<ModelStat[]>([]);
  const [dailyTopModels, setDailyTopModels] = useState<Record<string, ModelStat[]>>({});
  const [topProviders, setTopProviders] = useState<ProviderStat[]>([]);
  const [dailyProviders, setDailyProviders] = useState<Record<string, ProviderStat[]>>({});
  const [topAgents, setTopAgents] = useState<AgentStat[]>([]);
  const [dailyAgents, setDailyAgents] = useState<Record<string, AgentStat[]>>({});
  const [dailyData, setDailyData] = useState<DailyData[]>([]);
  const [heatmapData, setHeatmapData] = useState<HeatmapData[]>([]);
  const [hourlyData, setHourlyData] = useState<DailyData[]>([]);
  const [latencyByModel, setLatencyByModel] = useState<LatencyModelStat[]>([]);
  const [latencyDaily, setLatencyDaily] = useState<LatencyDayStat[]>([]);
  const [dailyLatencyByModel, setDailyLatencyByModel] = useState<Record<string, LatencyModelStat[]>>({});
  const [timezoneOffsetMinutes, setTimezoneOffsetMinutes] = useState<number>(0);
  const clientTimezoneOffsetMinutes = useMemo(
    () => getClientTimezoneOffsetMinutes(),
    []
  );
  const [todayData, setTodayData] = useState<TodayData | null>(null);
  const [yesterdayData, setYesterdayData] = useState<TodayData | null>(null);
  const [lastActiveAt, setLastActiveAt] = useState<Date | null>(null);
  const [totalDays, setTotalDays] = useState<number>(0);

  const [providers, setProviders] = useState<Array<{ id: string; name: string }>>([]);
  // 空数组 = 不筛选（All）；多选值以重复 query 参数传给 /api/dashboard
  const [selectedProviders, setSelectedProviders] = useState<string[]>([]);
  const selectedProvidersRef = useRef<string[]>([]);

  const [models, setModels] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const selectedModelsRef = useRef<string[]>([]);

  const [agents, setAgents] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const selectedAgentsRef = useRef<string[]>([]);

  const [devices, setDevices] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedDevices, setSelectedDevices] = useState<string[]>([]);
  const selectedDevicesRef = useRef<string[]>([]);

  // Key 维度 = 记录里的 vk 名（token_records.agent）
  const [keys, setKeys] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const selectedKeysRef = useRef<string[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [dailyRange, setDailyRange] = useState(7);
  const dailyRangeRef = useRef(7);
  const [isRangeInitialized, setIsRangeInitialized] = useState(false);

  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [refreshDuration, setRefreshDuration] = useState<number | null>(null);

  const [, setTick] = useState(0);

  const [isSimulatorOpen, setIsSimulatorOpen] = useState(false);

  // 桌面侧栏底部操作组：仅 Dashboard 页注册，Admin 页不挂载自动消失
  const dashboardActions = useMemo(
    () => (
      <div className="flex flex-col gap-2">
        <NumberFormatToggle />
        <button
          type="button"
          onClick={() => setIsSimulatorOpen(true)}
          className="inline-flex items-center justify-center gap-2 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50"
        >
          Price Simulation
        </button>
      </div>
    ),
    []
  );

  useEffect(() => {
    setSidebarActions(dashboardActions);
    return () => setSidebarActions(null);
  }, [setSidebarActions, dashboardActions]);

  const isMobile = useMemo(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(max-width: 767px)").matches,
    []
  );

  const statsRef = useRef<Stats | null>(null);
  const topModelsRef = useRef<ModelStat[]>([]);
  const dailyDataRef = useRef<DailyData[]>([]);
  const isVisibleRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);
  const refreshTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    statsRef.current = stats;
  }, [stats]);

  useEffect(() => {
    topModelsRef.current = topModels;
  }, [topModels]);

  useEffect(() => {
    dailyDataRef.current = dailyData;
  }, [dailyData]);

  useEffect(() => {
    dailyRangeRef.current = dailyRange;
  }, [dailyRange]);

  useEffect(() => {
    selectedModelsRef.current = selectedModels;
  }, [selectedModels]);

  useEffect(() => {
    selectedProvidersRef.current = selectedProviders;
  }, [selectedProviders]);

  useEffect(() => {
    selectedAgentsRef.current = selectedAgents;
  }, [selectedAgents]);

  useEffect(() => {
    selectedDevicesRef.current = selectedDevices;
  }, [selectedDevices]);

  useEffect(() => {
    selectedKeysRef.current = selectedKeys;
  }, [selectedKeys]);

  const fetchProviders = useCallback(async () => {
    try {
      const res = await apiFetch("/api/providers");
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        setProviders(json.data);
      }
    } catch (err) {
      console.error("Failed to fetch providers:", err);
    }
  }, []);

  const fetchModels = useCallback(async () => {
    try {
      const res = await apiFetch("/api/models");
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        setModels(json.data);
      }
    } catch (err) {
      console.error("Failed to fetch models:", err);
    }
  }, []);

  const fetchAgents = useCallback(async () => {
    try {
      const res = await apiFetch("/api/agents");
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        setAgents(json.data);
      }
    } catch (err) {
      console.error("Failed to fetch agents:", err);
    }
  }, []);

  const fetchDevices = useCallback(async () => {
    try {
      const res = await apiFetch("/api/devices");
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        setDevices(json.data);
      }
    } catch (err) {
      console.error("Failed to fetch devices:", err);
    }
  }, []);

  const fetchKeys = useCallback(async () => {
    try {
      const res = await apiFetch("/api/keys");
      const json = await res.json();
      if (json.success && Array.isArray(json.data)) {
        setKeys(json.data);
      }
    } catch (err) {
      console.error("Failed to fetch keys:", err);
    }
  }, []);

  useEffect(() => {
    if (isMobile) return;
    fetchProviders();
    fetchModels();
    fetchAgents();
    fetchDevices();
    fetchKeys();
  }, [fetchProviders, fetchModels, fetchAgents, fetchDevices, fetchKeys, isMobile]);

  const buildDashboardUrl = useCallback(() => {
    const url = new URL("/api/dashboard", window.location.origin);
    url.searchParams.set("range", `${dailyRangeRef.current}d`);
    url.searchParams.set(
      "tzOffset",
      String(clientTimezoneOffsetMinutes)
    );
    if (selectedProvidersRef.current.length > 0) {
      for (const value of selectedProvidersRef.current) {
        url.searchParams.append("provider", value);
      }
    }
    if (selectedModelsRef.current.length > 0) {
      for (const value of selectedModelsRef.current) {
        url.searchParams.append("model", value);
      }
    }
    if (selectedAgentsRef.current.length > 0) {
      for (const value of selectedAgentsRef.current) {
        url.searchParams.append("agent", value);
      }
    }
    if (selectedDevicesRef.current.length > 0) {
      for (const value of selectedDevicesRef.current) {
        url.searchParams.append("device", value);
      }
    }
    if (selectedKeysRef.current.length > 0) {
      for (const value of selectedKeysRef.current) {
        url.searchParams.append("vk", value);
      }
    }
    return url.toString();
  }, [clientTimezoneOffsetMinutes]);

  const fetchDashboard = useCallback(
    async (options?: {
      skipLoading?: boolean;
      signal?: AbortSignal;
      onDataReady?: (endTime: number) => void;
    }) => {
      if (!isVisibleRef.current) return;

      let aborted = false;
      const isFirstLoad = !statsRef.current && !dailyDataRef.current;
      if (!options?.skipLoading && isFirstLoad) {
        setLoading(true);
      }

      setError(null);

      try {
        const res = await apiFetch(buildDashboardUrl(), {
          signal: options?.signal,
        });
        if (!res.ok) {
          setError(`HTTP ${res.status}`);
          return;
        }

        const json = await res.json();
        if (!json.success) {
          setError(json.error || "Dashboard error");
          return;
        }

        const { total, totalDays, totalTopModels, today, yesterday, daily, models, todayModels, dailyModels, topProviders, dailyProviders, topAgents, dailyAgents, heatmap, hourly, latency, timezoneOffsetMinutes: responseTimezoneOffsetMinutes } = json.data;

        setTotalDays(Number(totalDays) || 0);

        setStats(
          total?.[0]
            ? {
                totalInput: Number(total[0].totalInput || 0),
                totalOutput: Number(total[0].totalOutput || 0),
                totalInputCached: Number(total[0].totalInputCached || 0),
                totalInputUncached: Number(total[0].totalInputUncached || 0),
                totalCacheWrite: Number(total[0].totalCacheWrite || 0),
                count: Number(total[0].count || 0),
                totalCost: Number(total[0].totalCost || 0),
                costPerMillionTokens: Number(total[0].costPerMillionTokens || 0),
                costPerMillionInput: Number(total[0].costPerMillionInput || 0),
                costPerMillionCacheRead: Number(total[0].costPerMillionCacheRead || 0),
                costPerMillionCacheWrite: Number(total[0].costPerMillionCacheWrite || 0),
                costPerMillionOutput: Number(total[0].costPerMillionOutput || 0),
              }
            : null
        );
        if (total?.[0]?.lastActiveAt) {
          setLastActiveAt(new Date(total[0].lastActiveAt));
        }

        setTodayData(
          today
            ? {
                totalInput: Number(today.totalInput || 0),
                totalOutput: Number(today.totalOutput || 0),
                totalInputCached: Number(today.totalInputCached || 0),
                totalInputUncached: Number(today.totalInputUncached || 0),
                totalCacheWrite: Number(today.totalCacheWrite || 0),
                count: Number(today.count || 0),
                totalCost: Number(today.totalCost || 0),
                costPerMillionTokens: Number(today.costPerMillionTokens || 0),
                costPerMillionInput: Number(today.costPerMillionInput || 0),
                costPerMillionCacheRead: Number(today.costPerMillionCacheRead || 0),
                costPerMillionCacheWrite: Number(today.costPerMillionCacheWrite || 0),
                costPerMillionOutput: Number(today.costPerMillionOutput || 0),
              }
            : null
        );

        setYesterdayData(
          yesterday
            ? {
                totalInput: Number(yesterday.totalInput || 0),
                totalOutput: Number(yesterday.totalOutput || 0),
                totalInputCached: Number(yesterday.totalInputCached || 0),
                totalInputUncached: Number(yesterday.totalInputUncached || 0),
                totalCacheWrite: Number(yesterday.totalCacheWrite || 0),
                count: Number(yesterday.count || 0),
                totalCost: Number(yesterday.totalCost || 0),
                costPerMillionTokens: Number(yesterday.costPerMillionTokens || 0),
                costPerMillionInput: Number(yesterday.costPerMillionInput || 0),
                costPerMillionCacheRead: Number(yesterday.costPerMillionCacheRead || 0),
                costPerMillionCacheWrite: Number(yesterday.costPerMillionCacheWrite || 0),
                costPerMillionOutput: Number(yesterday.costPerMillionOutput || 0),
              }
            : null
        );

        setTopModels(
          models?.map((m: ModelStat) => ({
            group: m.group,
            canonicalId: m.canonicalId || m.group,
            displayName: m.displayName || m.group,
            totalInput: Number(m.totalInput || 0),
            totalOutput: Number(m.totalOutput || 0),
            totalInputCached: Number(m.totalInputCached || 0),
            totalInputUncached: Number(m.totalInputUncached || 0),
            totalCacheWrite: Number(m.totalCacheWrite || 0),
            count: Number(m.count || 0),
            totalCost: Number(m.totalCost || 0),
            costPerMillionTokens: Number(m.costPerMillionTokens || 0),
            costPerMillionInput: Number(m.costPerMillionInput || 0),
            costPerMillionCacheRead: Number(m.costPerMillionCacheRead || 0),
            costPerMillionCacheWrite: Number(m.costPerMillionCacheWrite || 0),
            costPerMillionOutput: Number(m.costPerMillionOutput || 0),
          })) ?? []
        );

        setTotalTopModels(
          totalTopModels?.slice(0, 5).map((m: ModelStat) => ({
            group: m.group,
            canonicalId: m.canonicalId || m.group,
            displayName: m.displayName || m.group,
            totalInput: Number(m.totalInput || 0),
            totalOutput: Number(m.totalOutput || 0),
            totalInputCached: Number(m.totalInputCached || 0),
            totalInputUncached: Number(m.totalInputUncached || 0),
            totalCacheWrite: Number(m.totalCacheWrite || 0),
            count: Number(m.count || 0),
            totalCost: Number(m.totalCost || 0),
            costPerMillionTokens: Number(m.costPerMillionTokens || 0),
            costPerMillionInput: Number(m.costPerMillionInput || 0),
            costPerMillionCacheRead: Number(m.costPerMillionCacheRead || 0),
            costPerMillionCacheWrite: Number(m.costPerMillionCacheWrite || 0),
            costPerMillionOutput: Number(m.costPerMillionOutput || 0),
          })) ?? []
        );

        setTodayTopModels(
          todayModels?.slice(0, 5).map((m: ModelStat) => ({
            group: m.group,
            canonicalId: m.canonicalId || m.group,
            displayName: m.displayName || m.group,
            totalInput: Number(m.totalInput || 0),
            totalOutput: Number(m.totalOutput || 0),
            totalInputCached: Number(m.totalInputCached || 0),
            totalInputUncached: Number(m.totalInputUncached || 0),
            totalCacheWrite: Number(m.totalCacheWrite || 0),
            count: Number(m.count || 0),
            totalCost: Number(m.totalCost || 0),
            costPerMillionTokens: Number(m.costPerMillionTokens || 0),
            costPerMillionInput: Number(m.costPerMillionInput || 0),
            costPerMillionCacheRead: Number(m.costPerMillionCacheRead || 0),
            costPerMillionCacheWrite: Number(m.costPerMillionCacheWrite || 0),
            costPerMillionOutput: Number(m.costPerMillionOutput || 0),
          })) ?? []
        );

        setDailyTopModels(dailyModels ?? {});

        setTopProviders(
          topProviders?.map((p: ProviderStat) => ({
            provider: p.provider,
            providerName: p.providerName || p.provider,
            totalInput: Number(p.totalInput || 0),
            totalInputCached: Number(p.totalInputCached || 0),
            totalOutput: Number(p.totalOutput || 0),
            totalCost: Number(p.totalCost || 0),
            count: Number(p.count || 0),
          })) ?? []
        );

        const parsedDailyProviders: Record<string, ProviderStat[]> = {};
        for (const [date, list] of Object.entries(
          (dailyProviders ?? {}) as Record<string, ProviderStat[]>
        )) {
          parsedDailyProviders[date] = list.map((p) => ({
            provider: p.provider,
            providerName: p.providerName || p.provider,
            totalInput: Number(p.totalInput || 0),
            totalInputCached: Number(p.totalInputCached || 0),
            totalOutput: Number(p.totalOutput || 0),
            totalCost: Number(p.totalCost || 0),
            count: Number(p.count || 0),
          }));
        }
        setDailyProviders(parsedDailyProviders);

        setTopAgents(
          topAgents?.map((a: AgentStat) => ({
            agent: a.agent,
            totalInput: Number(a.totalInput || 0),
            totalInputCached: Number(a.totalInputCached || 0),
            totalOutput: Number(a.totalOutput || 0),
            count: Number(a.count || 0),
          })) ?? []
        );

        const parsedDailyAgents: Record<string, AgentStat[]> = {};
        for (const [date, list] of Object.entries(
          (dailyAgents ?? {}) as Record<string, AgentStat[]>
        )) {
          parsedDailyAgents[date] = list.map((a) => ({
            agent: a.agent,
            totalInput: Number(a.totalInput || 0),
            totalInputCached: Number(a.totalInputCached || 0),
            totalOutput: Number(a.totalOutput || 0),
            count: Number(a.count || 0),
          }));
        }
        setDailyAgents(parsedDailyAgents);

        setDailyData(daily ?? []);
        setHeatmapData(heatmap ?? []);
        setHourlyData(hourly ?? []);
        setLatencyByModel(latency?.byModel ?? []);
        setLatencyDaily(latency?.daily ?? []);
        setDailyLatencyByModel(
          (latency?.dailyByModel ?? {}) as Record<string, LatencyModelStat[]>
        );
        setTimezoneOffsetMinutes(
          typeof responseTimezoneOffsetMinutes === "number"
            ? responseTimezoneOffsetMinutes
            : clientTimezoneOffsetMinutes
        );

        setLastUpdated(new Date());

        options?.onDataReady?.(performance.now());
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          aborted = true;
          return;
        }
        console.error("Fetch dashboard error:", err);
        setError("Network error");
      } finally {
        if (!aborted && !options?.skipLoading) {
          setLoading(false);
        }
      }
    },
    [buildDashboardUrl, clientTimezoneOffsetMinutes]
  );

  const refreshFilters = useCallback(
    async (onReady?: (endTime: number) => void) => {
      if (isMobile) {
        onReady?.(performance.now());
        return;
      }
      await Promise.allSettled([
        fetchProviders(),
        fetchModels(),
        fetchAgents(),
        fetchDevices(),
        fetchKeys(),
      ]);
      onReady?.(performance.now());
    },
    [fetchProviders, fetchModels, fetchAgents, fetchDevices, fetchKeys, isMobile]
  );

  const refreshAll = useCallback(
    async (options?: {
      skipLoading?: boolean;
      signal?: AbortSignal;
    }) => {
      const startTime = performance.now();
      let dashboardEndTime = 0;
      let filtersEndTime = 0;

      await Promise.allSettled([
        fetchDashboard({
          ...options,
          onDataReady: (endTime) => {
            dashboardEndTime = endTime;
          },
        }),
        refreshFilters((endTime) => {
          filtersEndTime = endTime;
        }),
      ]);

      if (dashboardEndTime > 0 && filtersEndTime > 0) {
        setRefreshDuration(Math.round(Math.max(dashboardEndTime, filtersEndTime) - startTime));
      }
    },
    [fetchDashboard, refreshFilters]
  );

  const scheduleRefresh = useCallback(
    (options?: { skipLoading?: boolean }) => {
      if (!isVisibleRef.current) return;

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      if (refreshTimeoutRef.current) {
        clearTimeout(refreshTimeoutRef.current);
      }

      abortControllerRef.current = new AbortController();
      refreshTimeoutRef.current = setTimeout(() => {
        refreshAll({ ...options, signal: abortControllerRef.current?.signal });
      }, 150);
    },
    [refreshAll]
  );

  useEffect(() => {
    const saved = localStorage.getItem("token-tracker-daily-range");
    if (saved) {
      const parsed = Number(saved);
      if (DAILY_RANGE_OPTIONS.includes(parsed)) {
        setDailyRange(parsed);
        dailyRangeRef.current = parsed;
      }
    }
    setIsRangeInitialized(true);
  }, []);

  useEffect(() => {
    if (isRangeInitialized) {
      scheduleRefresh();
    }
  }, [isRangeInitialized, scheduleRefresh]);

  const handleProvidersChange = useCallback(
    (next: string[]) => {
      setSelectedProviders(next);
      selectedProvidersRef.current = next;
      scheduleRefresh({ skipLoading: true });
    },
    [scheduleRefresh]
  );

  const handleModelsChange = useCallback(
    (next: string[]) => {
      setSelectedModels(next);
      selectedModelsRef.current = next;
      scheduleRefresh({ skipLoading: true });
    },
    [scheduleRefresh]
  );

  const handleAgentsChange = useCallback(
    (next: string[]) => {
      setSelectedAgents(next);
      selectedAgentsRef.current = next;
      scheduleRefresh({ skipLoading: true });
    },
    [scheduleRefresh]
  );

  const handleDevicesChange = useCallback(
    (next: string[]) => {
      setSelectedDevices(next);
      selectedDevicesRef.current = next;
      scheduleRefresh({ skipLoading: true });
    },
    [scheduleRefresh]
  );

  const handleKeysChange = useCallback(
    (next: string[]) => {
      setSelectedKeys(next);
      selectedKeysRef.current = next;
      scheduleRefresh({ skipLoading: true });
    },
    [scheduleRefresh]
  );

  const handleDailyRangeChange = useCallback(
    (newRange: number) => {
      setDailyRange(newRange);
      dailyRangeRef.current = newRange;
      localStorage.setItem("token-tracker-daily-range", String(newRange));
      scheduleRefresh({ skipLoading: true });
    },
    [scheduleRefresh]
  );

  useEffect(() => {
    return () => {
      if (refreshTimeoutRef.current) {
        clearTimeout(refreshTimeoutRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  useEffect(() => {
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") {
        refreshAll({ skipLoading: true });
      }
    }, 120000);
    return () => clearInterval(interval);
  }, [refreshAll]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      isVisibleRef.current = document.visibilityState === "visible";
      if (document.visibilityState === "visible") {
        refreshAll({ skipLoading: true });
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [refreshAll]);

  useEffect(() => {
    const interval = setInterval(() => {
      setTick((n) => n + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  return (
    <main className="min-h-screen bg-gray-50 p-4 pb-20 md:p-8 md:pb-8">
      <div className="md:hidden flex flex-col gap-4">
          <h1 className="flex items-baseline gap-2 text-lg font-bold text-gray-900">
            <span className="truncate">Token Tracker</span>
            <span className="shrink-0 text-[11px] font-normal leading-none text-gray-400 select-all">
              {process.env.NEXT_PUBLIC_APP_VERSION || "dev"}
            </span>
            <a
              href="https://github.com/caibingcheng/token-tracker"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub repository"
              className="ml-auto shrink-0 self-center p-1.5 text-gray-400 hover:text-gray-700"
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.55v-2.1c-3.2.7-3.88-1.36-3.88-1.36-.53-1.34-1.29-1.7-1.29-1.7-1.05-.72.08-.71.08-.71 1.16.08 1.77 1.19 1.77 1.19 1.04 1.78 2.72 1.27 3.38.97.11-.76.41-1.27.74-1.56-2.55-.29-5.24-1.28-5.24-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .96-.31 3.15 1.18a10.9 10.9 0 0 1 5.74 0c2.18-1.49 3.14-1.18 3.14-1.18.63 1.59.23 2.76.12 3.05.74.81 1.19 1.84 1.19 3.1 0 4.43-2.69 5.41-5.25 5.69.42.36.79 1.08.79 2.18v3.24c0 .3.21.67.8.55A11.5 11.5 0 0 0 23.5 12C23.5 5.73 18.27.5 12 .5Z" />
              </svg>
            </a>
          </h1>
          <MobileSummary
            stats={stats}
            today={todayData}
            todayTopModels={todayTopModels}
            loading={loading}
            error={error}
          />
        </div>
        <div className="hidden md:block max-w-7xl mx-auto">
          <div className="sticky top-0 z-20 -mx-8 bg-gray-50 px-8 py-3 mb-6">
            <div className="flex flex-wrap items-center gap-2">
              <MultiSelect
                label="Agents"
                allLabel="All Agents"
                options={agents}
                value={selectedAgents}
                onChange={handleAgentsChange}
              />
              <MultiSelect
                label="Providers"
                allLabel="All Providers"
                options={providers}
                value={selectedProviders}
                onChange={handleProvidersChange}
              />
              <MultiSelect
                label="Models"
                allLabel="All Models"
                options={models}
                value={selectedModels}
                onChange={handleModelsChange}
              />
              <MultiSelect
                label="Devices"
                allLabel="All Devices"
                options={devices}
                value={selectedDevices}
                onChange={handleDevicesChange}
              />
              <MultiSelect
                label="Keys"
                allLabel="All Keys"
                options={keys}
                value={selectedKeys}
                onChange={handleKeysChange}
              />
            </div>
            {lastActiveAt && (
              <p className="text-xs text-gray-400 mt-2">
                Last active token at {lastActiveAt.toLocaleString()}
              </p>
            )}
          </div>

        <section id="heatmap-section" className="scroll-mt-28">
          <UsageHeatmap data={heatmapData} loading={loading} timezoneOffsetMinutes={timezoneOffsetMinutes} />
        </section>

        <section id="stats-section" className="scroll-mt-28">
          <StatsCards stats={stats} totalDays={totalDays} loading={loading} error={error} topModels={totalTopModels} />
        </section>

        <section id="today-section" className="scroll-mt-28">
          <TodayOverview
            today={todayData}
            yesterday={yesterdayData}
            loading={loading}
            topModels={todayTopModels}
          />
        </section>

        <section id="trends-section" className="scroll-mt-28">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between mb-4 gap-2">
            <h2 className="text-lg font-semibold">Last {dailyRange} Daily Usage</h2>
            <div className="inline-flex rounded-md overflow-hidden flex-shrink-0">
              {RANGE_OPTIONS.map((days, index) => (
                <button
                  key={days}
                  type="button"
                  onClick={() => handleDailyRangeChange(days)}
                  aria-pressed={dailyRange === days}
                  className={`
                    px-2 md:px-3 py-1 text-xs md:text-sm font-medium transition-all active:scale-95 min-h-[40px] md:min-h-0
                    ${dailyRange === days
                      ? "bg-blue-600 text-white md:hover:bg-blue-700"
                      : "bg-gray-100 text-gray-600 md:hover:bg-blue-50 md:hover:text-blue-700"
                    }
                    ${index !== RANGE_OPTIONS.length - 1 ? "border-r border-gray-200" : ""}
                  `}
                >
                  {days}d
                </button>
              ))}
            </div>
          </div>
          <DailyUsageChart
            rawData={dailyData}
            loading={loading}
            error={error}
            range={dailyRange}
            topModels={topModels}
            dailyTopModels={dailyTopModels}
            topProviders={topProviders}
            dailyProviders={dailyProviders}
            topAgents={topAgents}
            dailyAgents={dailyAgents}
            hourly={hourlyData}
            latencyDaily={latencyDaily}
            latencyByModel={latencyByModel}
            dailyLatencyByModel={dailyLatencyByModel}
            timezoneOffsetMinutes={timezoneOffsetMinutes}
          />
        </section>

        <div className="mt-8 py-4 border-t border-gray-200 flex flex-col md:flex-row justify-between items-start md:items-center gap-2 text-sm text-gray-500">
          <span>
            Updated {formatTimeAgo(lastUpdated)}
            {refreshDuration !== null && ` · Refreshed in ${refreshDuration}ms`}
          </span>
          {priceUpdateTime}
        </div>

        <PriceSimulatorModal
          isOpen={isSimulatorOpen}
          onClose={() => setIsSimulatorOpen(false)}
          defaultAgent={singleSelection(selectedAgents)}
          defaultProvider={singleSelection(selectedProviders)}
          defaultModel={singleSelection(selectedModels)}
          agents={agents}
          providers={providers}
          models={models}
        />
      </div>
    </main>
  );
}
