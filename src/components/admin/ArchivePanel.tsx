"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/client/api-client";
import { pillAction } from "./buttons";

interface ArchiveStatus {
  retentionDays: number;
  defaultRetentionDays: number;
  minRetentionDays: number;
  cutoffDay: string | null;
  archivedDays: number;
  firstArchivedDay: string | null;
  lastArchivedDay: string | null;
  archivedRequests: number;
  dirtyDays: number;
  pendingRows: number;
}

interface RunResult {
  skipped: boolean;
  cutoffDay: string | null;
  rebuiltDays: number;
  failedDays: number;
  trimmedDays: number;
}

// 全时段聚合归档区（token_daily_total）：状态 + 保留天数 + 手动跑一轮。
// 语义见 docs/agents/data-conventions.md「全时段聚合与归档区」。
export default function ArchivePanel() {
  const [status, setStatus] = useState<ArchiveStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [retentionDraft, setRetentionDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch("/api/admin/archive");
      const json = await res.json();
      if (!json.success) {
        setError(json.error || "Failed to load archive status");
        return;
      }
      setStatus(json.data);
      setRetentionDraft(String(json.data.retentionDays));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load archive status");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const saveRetention = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch("/api/admin/archive", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ retentionDays: Number(retentionDraft) }),
      });
      const json = await res.json();
      if (!json.success) {
        setError(json.error || "Failed to update retention");
        return;
      }
      setNotice(`Retention set to ${json.data.retentionDays} days. It takes effect on the next archive run.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update retention");
    } finally {
      setSaving(false);
    }
  };

  const runNow = async () => {
    setRunning(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiFetch("/api/admin/archive", { method: "POST" });
      const json = await res.json();
      if (!json.success) {
        setError(json.error || "Archive run failed");
        return;
      }
      const data = json.data as RunResult;
      setNotice(
        data.skipped
          ? "Another archive run is in progress; skipped."
          : `Rebuilt ${data.rebuiltDays} day(s), failed ${data.failedDays}, trimmed ${data.trimmedDays}. Cutoff is now ${data.cutoffDay ?? "-"}.`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Archive run failed");
    } finally {
      setRunning(false);
    }
  };

  if (loading) {
    return <div className="py-12 text-center text-sm text-gray-400">Loading…</div>;
  }

  const minDays = status?.minRetentionDays ?? 31;
  const draftNumber = Number(retentionDraft);
  const retentionChanged =
    status !== null && Number.isFinite(draftNumber) && draftNumber !== status.retentionDays;
  const retentionValid =
    Number.isInteger(draftNumber) && draftNumber >= minDays;
  const busy = saving || running;

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-gray-200 bg-white p-4">
        <h2 className="mb-1 text-sm font-semibold text-gray-800">
          Archived aggregates
        </h2>
        <p className="mb-4 text-xs text-gray-500">
          Dashboard&apos;s Total Summary and the 365-day heatmap read a per-day rollup
          (<code className="font-mono">token_daily_total</code>) for everything older than the
          retention window, and raw records for the rest. Records are never deleted by this
          process — only the rollup is written.
        </p>

        <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="Cutoff day (exclusive)" value={status?.cutoffDay ?? "not archived yet"} mono />
          <Stat
            label="Archived days"
            value={`${status?.archivedDays ?? 0} (${status?.archivedRequests ?? 0} requests)`}
          />
          <Stat
            label="Archived range"
            value={
              status?.firstArchivedDay
                ? `${status.firstArchivedDay} → ${status.lastArchivedDay}`
                : "-"
            }
            mono
          />
          <Stat
            label="Pending rows"
            value={`${status?.pendingRows ?? 0} (${status?.dirtyDays ?? 0} dirty days)`}
          />
        </div>

        <div className="border-t border-gray-100 pt-4">
          {/* 标签独占一行，输入框与按钮同处一行 —— 否则按钮会跟着 label 的
              helper 文本一起被 items-end 拉到输入框下方 */}
          <span className="mb-1 block text-xs font-medium text-gray-600">
            Raw retention (days)
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="number"
              min={minDays}
              value={retentionDraft}
              onChange={(e) => setRetentionDraft(e.target.value)}
              aria-label="Raw retention (days)"
              className="h-10 w-32 rounded border border-gray-300 px-2 text-base tabular-nums md:h-8 md:text-sm"
            />
            <button
              type="button"
              onClick={saveRetention}
              disabled={busy || !retentionChanged || !retentionValid}
              className={`${pillAction.primary} md:h-8`}
            >
              {saving ? "Saving…" : "Save"}
            </button>

            <button
              type="button"
              onClick={runNow}
              disabled={busy}
              className={`${pillAction.neutral} md:h-8`}
            >
              {running ? "Archiving…" : "Run archive now"}
            </button>
          </div>
          <p className="mt-1 text-[11px] text-gray-400">
            ≥ {minDays}, default {status?.defaultRetentionDays ?? 45}: the hourly chart and
            latency stats read raw rows only. Raising it beyond your oldest data effectively
            unarchives everything — Total Summary and the heatmap then scan raw rows in full.
          </p>
        </div>

        <div aria-live="polite">
          {error && <p className="mt-3 text-xs text-red-600">{error}</p>}
          {notice && <p className="mt-3 text-xs text-green-700">{notice}</p>}
        </div>
      </section>
    </div>
  );
}

function Stat({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="rounded-lg bg-gray-50 p-3">
      <p className="text-[11px] text-gray-400">{label}</p>
      <p
        className={`mt-1 text-sm font-semibold text-gray-800 ${mono ? "font-mono text-xs" : ""}`}
      >
        {value}
      </p>
    </div>
  );
}
