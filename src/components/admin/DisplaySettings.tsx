"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/client/api-client";
import { linkAction, pillAction } from "./buttons";
import { useConfirm } from "./ConfirmDialog";
import {
  AdminMobileCard,
  AdminMobileCards,
  AdminMobileEmpty,
  AdminTable,
  AdminTableBody,
  AdminTableEmptyRow,
  AdminTableHead,
  AdminTd,
} from "./table";

interface DisplayData {
  groups: Array<{ name: string; patterns: string[] }>;
}

interface ObservedAgentToken {
  token: string;
  name: string;
  source: "manual" | "builtin" | "as-is";
}

// 行数据 = 服务端持久态（load 即落库）；pending = 已追加但未保存的新行
interface HiddenGroupRule {
  name: string;
  patterns: string;
  pending?: boolean;
}

interface AliasRule {
  name: string;
  aliases: string;
  pending?: boolean;
}

interface AgentAliasRule {
  name: string;
  aliases: string;
  pending?: boolean;
}

interface PutResult {
  ok: boolean;
  error: string;
}

// 行级 Actions 桌面样式：文本链接 Edit · Delete / Save · Cancel（样式见 ./buttons）
function DesktopActions({
  editing,
  busy,
  canSave,
  onSave,
  onCancel,
  onEdit,
  onDelete,
}: {
  editing: boolean;
  busy: boolean;
  canSave: boolean;
  onSave: () => void;
  onCancel: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <AdminTd align="right" className="whitespace-nowrap">
      {editing ? (
        <>
          <button
            type="button"
            onClick={onSave}
            disabled={busy || !canSave}
            className={linkAction.primary}
          >
            {busy ? "Saving…" : "Save"}
          </button>
          {" · "}
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className={linkAction.neutral}
          >
            Cancel
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={onEdit}
            disabled={busy}
            className={linkAction.primary}
          >
            Edit
          </button>
          {" · "}
          <button
            type="button"
            onClick={onDelete}
            disabled={busy}
            className={linkAction.danger}
          >
            Delete
          </button>
        </>
      )}
    </AdminTd>
  );
}

// 行级 Actions 移动端样式：带边框按钮（样式见 ./buttons，含 min-h-[40px] 触摸区）
function MobileActions({
  editing,
  busy,
  canSave,
  onSave,
  onCancel,
  onEdit,
  onDelete,
}: {
  editing: boolean;
  busy: boolean;
  canSave: boolean;
  onSave: () => void;
  onCancel: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return editing ? (
    <>
      <button
        type="button"
        onClick={onSave}
        disabled={busy || !canSave}
        className={pillAction.primary}
      >
        {busy ? "Saving…" : "Save"}
      </button>
      <button
        type="button"
        onClick={onCancel}
        disabled={busy}
        className={pillAction.neutral}
      >
        Cancel
      </button>
    </>
  ) : (
    <>
      <button
        type="button"
        onClick={onEdit}
        disabled={busy}
        className={pillAction.primary}
      >
        Edit
      </button>
      <button
        type="button"
        onClick={onDelete}
        disabled={busy}
        className={pillAction.danger}
      >
        Delete
      </button>
    </>
  );
}

export default function DisplaySettings() {
  const [confirm, confirmDialog] = useConfirm();
  const [hiddenRules, setHiddenRules] = useState<HiddenGroupRule[]>([]);
  const [hiddenEditingIdx, setHiddenEditingIdx] = useState<number | null>(null);
  const [hiddenEditName, setHiddenEditName] = useState("");
  const [hiddenEditPatterns, setHiddenEditPatterns] = useState("");
  const [hiddenBusy, setHiddenBusy] = useState(false);
  const [hiddenError, setHiddenError] = useState<string | null>(null);

  const [aliasRules, setAliasRules] = useState<AliasRule[]>([]);
  const [aliasesEditingIdx, setAliasesEditingIdx] = useState<number | null>(null);
  const [aliasesEditName, setAliasesEditName] = useState("");
  const [aliasesEditValues, setAliasesEditValues] = useState("");
  const [aliasesBusy, setAliasesBusy] = useState(false);
  const [aliasesError, setAliasesError] = useState<string | null>(null);

  const [agentRules, setAgentRules] = useState<AgentAliasRule[]>([]);
  const [agentEditingIdx, setAgentEditingIdx] = useState<number | null>(null);
  const [agentEditName, setAgentEditName] = useState("");
  const [agentEditValues, setAgentEditValues] = useState("");
  const [agentAliasesBusy, setAgentAliasesBusy] = useState(false);
  const [agentAliasesError, setAgentAliasesError] = useState<string | null>(null);

  const [observedAgents, setObservedAgents] = useState<ObservedAgentToken[]>([]);
  const [editingObserved, setEditingObserved] = useState<string | null>(null);
  const [editingObservedName, setEditingObservedName] = useState("");

  const load = useCallback(async () => {
    const [res, aliasesRes, agentAliasesRes] = await Promise.all([
      apiFetch("/api/admin/settings/display"),
      apiFetch("/api/admin/settings/aliases"),
      apiFetch("/api/admin/settings/agent-aliases"),
    ]);
    const json = await res.json();
    const aliasesJson = await aliasesRes.json();
    const agentAliasesJson = await agentAliasesRes.json();
    if (json.success) {
      const d = json.data as DisplayData;
      setHiddenRules(
        d.groups.map((g) => ({ name: g.name, patterns: g.patterns.join(", ") }))
      );
    }
    if (aliasesJson.success) {
      const rules = aliasesJson.data as Array<{ name: string; aliases: string[] }>;
      setAliasRules(rules.map((r) => ({ name: r.name, aliases: r.aliases.join(", ") })));
    }
    if (agentAliasesJson.success) {
      const d = agentAliasesJson.data as {
        rules: Array<{ name: string; aliases: string[] }>;
        observed: ObservedAgentToken[];
      };
      setAgentRules(d.rules.map((r) => ({ name: r.name, aliases: r.aliases.join(", ") })));
      setObservedAgents(Array.isArray(d.observed) ? d.observed : []);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const putSetting = useCallback(async (url: string, payload: object): Promise<PutResult> => {
    try {
      const res = await apiFetch(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (json.success) return { ok: true, error: "" };
      return { ok: false, error: json.error || "Failed to save" };
    } catch {
      return { ok: false, error: "Network error" };
    }
  }, []);

  // ---- Provider Display Names（行编辑）----
  const toHiddenGroups = (rules: HiddenGroupRule[]) =>
    rules
      .filter((r) => !r.pending)
      .map((r) => ({
        name: r.name.trim(),
        patterns: r.patterns
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean),
      }))
      .filter((r) => r.patterns.length > 0);

  const startHiddenEdit = (idx: number) => {
    if (hiddenBusy) return;
    const r = hiddenRules[idx];
    if (!r) return;
    setHiddenEditName(r.name);
    setHiddenEditPatterns(r.patterns);
    setHiddenEditingIdx(idx);
  };

  const addHiddenRow = () => {
    if (hiddenBusy || hiddenEditingIdx !== null) return;
    setHiddenRules((prev) => [...prev, { name: "", patterns: "", pending: true }]);
    setHiddenEditName("");
    setHiddenEditPatterns("");
    setHiddenEditingIdx(hiddenRules.length);
  };

  const cancelHiddenEdit = () => {
    if (hiddenEditingIdx === null) return;
    if (hiddenRules[hiddenEditingIdx]?.pending) {
      setHiddenRules((prev) => prev.filter((_, i) => i !== hiddenEditingIdx));
    }
    setHiddenEditingIdx(null);
  };

  const saveHiddenRow = async () => {
    if (hiddenEditingIdx === null || hiddenBusy) return;
    if (!hiddenEditPatterns.trim()) return;
    const next = hiddenRules.map((r, i) =>
      i === hiddenEditingIdx ? { name: hiddenEditName, patterns: hiddenEditPatterns } : r
    );
    setHiddenBusy(true);
    setHiddenError(null);
    const result = await putSetting("/api/admin/settings/display", {
      groups: toHiddenGroups(next),
    });
    if (result.ok) {
      setHiddenEditingIdx(null);
      await load();
    } else {
      setHiddenError(result.error);
    }
    setHiddenBusy(false);
  };

  const deleteHiddenRow = async (idx: number) => {
    if (hiddenBusy) return;
    const rule = hiddenRules[idx];
    if (!rule) return;
    const ok = await confirm({
      title: "Delete provider display name",
      tone: "danger",
      confirmLabel: "Delete",
      message: (
        <p>
          Delete provider display name{" "}
          <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">
            {rule.name.trim() || "(unnamed)"}
          </code>
          ? Its grouped model names revert to the un-aliased provider label in Dashboard and
          Records.
        </p>
      ),
    });
    if (!ok) return;
    setHiddenBusy(true);
    setHiddenError(null);
    const result = await putSetting("/api/admin/settings/display", {
      groups: toHiddenGroups(hiddenRules.filter((_, i) => i !== idx)),
    });
    if (result.ok) {
      setHiddenEditingIdx(null);
      await load();
    } else {
      setHiddenError(result.error);
    }
    setHiddenBusy(false);
  };

  // ---- Model Display Names（行编辑）----
  const toAliasRules = (rules: AliasRule[]) =>
    rules
      .filter((r) => !r.pending)
      .map((r) => ({
        name: r.name.trim(),
        aliases: r.aliases
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean),
      }))
      .filter((r) => r.name !== "");

  const startAliasEdit = (idx: number) => {
    if (aliasesBusy) return;
    const r = aliasRules[idx];
    if (!r) return;
    setAliasesEditName(r.name);
    setAliasesEditValues(r.aliases);
    setAliasesEditingIdx(idx);
  };

  const addAliasRow = () => {
    if (aliasesBusy || aliasesEditingIdx !== null) return;
    setAliasRules((prev) => [...prev, { name: "", aliases: "", pending: true }]);
    setAliasesEditName("");
    setAliasesEditValues("");
    setAliasesEditingIdx(aliasRules.length);
  };

  const cancelAliasEdit = () => {
    if (aliasesEditingIdx === null) return;
    if (aliasRules[aliasesEditingIdx]?.pending) {
      setAliasRules((prev) => prev.filter((_, i) => i !== aliasesEditingIdx));
    }
    setAliasesEditingIdx(null);
  };

  const saveAliasRow = async () => {
    if (aliasesEditingIdx === null || aliasesBusy) return;
    if (!aliasesEditName.trim()) return;
    const next = aliasRules.map((r, i) =>
      i === aliasesEditingIdx ? { name: aliasesEditName, aliases: aliasesEditValues } : r
    );
    setAliasesBusy(true);
    setAliasesError(null);
    const result = await putSetting("/api/admin/settings/aliases", {
      rules: toAliasRules(next),
    });
    if (result.ok) {
      setAliasesEditingIdx(null);
      await load();
    } else {
      setAliasesError(result.error);
    }
    setAliasesBusy(false);
  };

  const deleteAliasRow = async (idx: number) => {
    if (aliasesBusy) return;
    const rule = aliasRules[idx];
    if (!rule) return;
    const ok = await confirm({
      title: "Delete model display name",
      tone: "danger",
      confirmLabel: "Delete",
      message: (
        <p>
          Delete model display name{" "}
          <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">
            {rule.name.trim() || "(unnamed)"}
          </code>
          ? Requests keep working, but its variants are no longer merged into one model name in
          stats.
        </p>
      ),
    });
    if (!ok) return;
    setAliasesBusy(true);
    setAliasesError(null);
    const result = await putSetting("/api/admin/settings/aliases", {
      rules: toAliasRules(aliasRules.filter((_, i) => i !== idx)),
    });
    if (result.ok) {
      setAliasesEditingIdx(null);
      await load();
    } else {
      setAliasesError(result.error);
    }
    setAliasesBusy(false);
  };

  // ---- Agent Display Names（行编辑）----
  const toAgentAliasRules = (rules: AgentAliasRule[]) =>
    rules
      .filter((r) => !r.pending)
      .map((r) => ({
        name: r.name.trim(),
        aliases: r.aliases
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean),
      }))
      .filter((r) => r.name !== "");

  const startAgentEdit = (idx: number) => {
    if (agentAliasesBusy) return;
    const r = agentRules[idx];
    if (!r) return;
    setAgentEditName(r.name);
    setAgentEditValues(r.aliases);
    setAgentEditingIdx(idx);
  };

  const addAgentRow = () => {
    if (agentAliasesBusy || agentEditingIdx !== null) return;
    setAgentRules((prev) => [...prev, { name: "", aliases: "", pending: true }]);
    setAgentEditName("");
    setAgentEditValues("");
    setAgentEditingIdx(agentRules.length);
  };

  const cancelAgentEdit = () => {
    if (agentEditingIdx === null) return;
    if (agentRules[agentEditingIdx]?.pending) {
      setAgentRules((prev) => prev.filter((_, i) => i !== agentEditingIdx));
    }
    setAgentEditingIdx(null);
  };

  const saveAgentRow = async () => {
    if (agentEditingIdx === null || agentAliasesBusy) return;
    if (!agentEditName.trim()) return;
    const next = agentRules.map((r, i) =>
      i === agentEditingIdx ? { name: agentEditName, aliases: agentEditValues } : r
    );
    setAgentAliasesBusy(true);
    setAgentAliasesError(null);
    const result = await putSetting("/api/admin/settings/agent-aliases", {
      rules: toAgentAliasRules(next),
    });
    if (result.ok) {
      setAgentEditingIdx(null);
      await load();
    } else {
      setAgentAliasesError(result.error);
    }
    setAgentAliasesBusy(false);
  };

  const deleteAgentRow = async (idx: number) => {
    if (agentAliasesBusy) return;
    const rule = agentRules[idx];
    if (!rule) return;
    const ok = await confirm({
      title: "Delete agent display name",
      tone: "danger",
      confirmLabel: "Delete",
      message: (
        <p>
          Delete agent display name{" "}
          <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">
            {rule.name.trim() || "(unnamed)"}
          </code>
          ? Its user agents fall back to the built-in mapping (or <code>unknown</code>) in stats.
        </p>
      ),
    });
    if (!ok) return;
    setAgentAliasesBusy(true);
    setAgentAliasesError(null);
    const result = await putSetting("/api/admin/settings/agent-aliases", {
      rules: toAgentAliasRules(agentRules.filter((_, i) => i !== idx)),
    });
    if (result.ok) {
      setAgentEditingIdx(null);
      await load();
    } else {
      setAgentAliasesError(result.error);
    }
    setAgentAliasesBusy(false);
  };

  // 把已观测 UA token 采纳为手动规则并立即持久化（无整块 Save）：
  // token 已在某手动行 aliases 中 → 更新该行 name；同名手动行存在 → 追加 token；
  // 否则新增一行。PUT 成功后 load() 刷新规则与 observed 列表。
  const adoptObservedAgent = async (token: string, name: string) => {
    const trimmed = name.trim();
    if (!trimmed || agentAliasesBusy) return;
    const base =
      agentEditingIdx !== null
        ? agentRules.map((r, i) =>
            i === agentEditingIdx ? { name: agentEditName, aliases: agentEditValues } : r
          )
        : agentRules;
    const tokenLc = token.toLowerCase();
    let rules = base.map((r) => ({ ...r }));
    const tokenRow = rules.findIndex((r) =>
      r.aliases
        .split(",")
        .map((a) => a.trim().toLowerCase())
        .filter(Boolean)
        .includes(tokenLc)
    );
    if (tokenRow >= 0) {
      rules[tokenRow] = { ...rules[tokenRow], name: trimmed };
    } else {
      const nameRow = rules.findIndex(
        (r) => r.name.trim().toLowerCase() === trimmed.toLowerCase()
      );
      if (nameRow >= 0) {
        rules[nameRow] = {
          ...rules[nameRow],
          aliases: rules[nameRow].aliases ? `${rules[nameRow].aliases}, ${token}` : token,
        };
      } else {
        rules = [...rules, { name: trimmed, aliases: token }];
      }
    }
    setAgentAliasesBusy(true);
    setAgentAliasesError(null);
    const result = await putSetting("/api/admin/settings/agent-aliases", {
      rules: toAgentAliasRules(rules),
    });
    if (result.ok) {
      setEditingObserved(null);
      setAgentEditingIdx(null);
      await load();
    } else {
      setAgentAliasesError(result.error);
    }
    setAgentAliasesBusy(false);
  };

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-6 shadow-sm">
      <h2 className="mb-1 text-lg font-semibold text-gray-900">Display</h2>
      <h3 className="mb-1 text-base font-semibold text-gray-900">
        Provider Display Names
      </h3>
      <p className="mb-4 text-sm text-gray-500">
        Normalize provider names for display and anonymize them. Each row: a
        display name and comma-separated matches (
        <code className="rounded bg-gray-100 px-1">*</code> suffix = prefix
        match, e.g. <code className="rounded bg-gray-100 px-1">vendor*</code>
        ). Empty display name renders as Provider A, B, C... Providers
        matching the same row are merged into one entry in provider-level
        stats (Top Providers, daily stacked chart, Speed table).
      </p>
      <AdminTable>
        <AdminTableHead
          columns={[
            { label: "Display name" },
            { label: "Matches" },
            { label: "Actions", align: "right" },
          ]}
        />
        <AdminTableBody>
          {hiddenRules.map((rule, idx) => {
            const editing = hiddenEditingIdx === idx;
            return (
              <tr key={idx}>
                <AdminTd>
                  {editing ? (
                    <input
                      value={hiddenEditName}
                      onChange={(e) => setHiddenEditName(e.target.value)}
                      placeholder="Display name (empty = Provider A, B, C...)"
                      className="w-full rounded border border-gray-300 px-2 py-1 text-base md:text-xs focus:border-blue-500 focus:outline-none"
                    />
                  ) : (
                    <span className="text-sm text-gray-900">
                      {rule.name || <span className="text-gray-400">(unnamed)</span>}
                    </span>
                  )}
                </AdminTd>
                <AdminTd>
                  {editing ? (
                    <input
                      value={hiddenEditPatterns}
                      onChange={(e) => setHiddenEditPatterns(e.target.value)}
                      placeholder="matches, comma separated (e.g. vendor*, vendor-partner)"
                      spellCheck={false}
                      className="w-full rounded border border-gray-300 px-2 py-1 font-mono text-base md:text-xs focus:border-blue-500 focus:outline-none"
                    />
                  ) : (
                    <span className="font-mono text-xs text-gray-600 break-all">{rule.patterns}</span>
                  )}
                </AdminTd>
                <DesktopActions
                  editing={editing}
                  busy={hiddenBusy}
                  canSave={hiddenEditPatterns.trim().length > 0}
                  onSave={saveHiddenRow}
                  onCancel={cancelHiddenEdit}
                  onEdit={() => startHiddenEdit(idx)}
                  onDelete={() => deleteHiddenRow(idx)}
                />
              </tr>
            );
          })}
          {hiddenRules.length === 0 && (
            <AdminTableEmptyRow colSpan={3}>No provider display names configured.</AdminTableEmptyRow>
          )}
        </AdminTableBody>
      </AdminTable>
      <AdminMobileCards>
        {hiddenRules.map((rule, idx) => {
          const editing = hiddenEditingIdx === idx;
          return (
            <AdminMobileCard key={idx}>
              <div className="flex justify-between items-start gap-2 mb-3">
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-gray-500">Display name</p>
                  {editing ? (
                    <input
                      value={hiddenEditName}
                      onChange={(e) => setHiddenEditName(e.target.value)}
                      placeholder="Display name (empty = Provider A, B, C...)"
                      className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm focus:border-blue-500 focus:outline-none"
                    />
                  ) : (
                    <p className="mt-0.5 text-sm text-gray-900">
                      {rule.name || <span className="text-gray-400">(unnamed)</span>}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <MobileActions
                    editing={editing}
                    busy={hiddenBusy}
                    canSave={hiddenEditPatterns.trim().length > 0}
                    onSave={saveHiddenRow}
                    onCancel={cancelHiddenEdit}
                    onEdit={() => startHiddenEdit(idx)}
                    onDelete={() => deleteHiddenRow(idx)}
                  />
                </div>
              </div>
              <div>
                <p className="text-xs text-gray-500">Matches</p>
                {editing ? (
                  <input
                    value={hiddenEditPatterns}
                    onChange={(e) => setHiddenEditPatterns(e.target.value)}
                    placeholder="matches, comma separated (e.g. vendor*, vendor-partner)"
                    spellCheck={false}
                    className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 font-mono text-base md:text-sm focus:border-blue-500 focus:outline-none"
                  />
                ) : (
                  <p className="mt-0.5 font-mono text-xs text-gray-600 break-all">{rule.patterns}</p>
                )}
              </div>
            </AdminMobileCard>
          );
        })}
        {hiddenRules.length === 0 && (
          <AdminMobileEmpty>No provider display names configured.</AdminMobileEmpty>
        )}
      </AdminMobileCards>
      <button
        type="button"
        onClick={addHiddenRow}
        disabled={hiddenEditingIdx !== null}
        className="rounded border border-gray-300 px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50 min-h-[40px] md:min-h-0"
      >
        + Add row
      </button>
      <p className="mt-1 text-xs text-gray-400">
        Each row is one alias entry; comma separates matches;
        <code className="rounded bg-gray-100 px-1">*</code> suffix = prefix match.
      </p>

      {hiddenError && (
        <div className="mt-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-600">
          {hiddenError}
        </div>
      )}

      <div className="mt-8 border-t border-gray-100 pt-6">
        <h3 className="mb-1 text-base font-semibold text-gray-900">
          Model Display Names
        </h3>
        <p className="mb-4 text-sm text-gray-500">
          Normalize model names across providers for display. Each row: a
          display name and comma-separated matches. Models not matching any row
          keep their original name. Pricing is always computed on the real model
          name; aliases only affect display roll-up.
        </p>

        <AdminTable>
          <AdminTableHead
            columns={[
              { label: "Display name" },
              { label: "Matches" },
              { label: "Actions", align: "right" },
            ]}
          />
          <AdminTableBody>
            {aliasRules.map((rule, idx) => {
              const editing = aliasesEditingIdx === idx;
              return (
                <tr key={idx}>
                  <AdminTd>
                    {editing ? (
                      <input
                        value={aliasesEditName}
                        onChange={(e) => setAliasesEditName(e.target.value)}
                        placeholder="Display name (e.g. Claude Sonnet 4.6)"
                        className="w-full rounded border border-gray-300 px-2 py-1 text-base md:text-xs focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <span className="text-sm text-gray-900">
                        {rule.name || <span className="text-gray-400">(unnamed)</span>}
                      </span>
                    )}
                  </AdminTd>
                  <AdminTd>
                    {editing ? (
                      <input
                        value={aliasesEditValues}
                        onChange={(e) => setAliasesEditValues(e.target.value)}
                        placeholder="matches, comma separated (e.g. claude-sonnet-4-6, anthropic/claude-sonnet-4-6)"
                        spellCheck={false}
                        className="w-full rounded border border-gray-300 px-2 py-1 font-mono text-base md:text-xs focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <span className="font-mono text-xs text-gray-600 break-all">{rule.aliases}</span>
                    )}
                  </AdminTd>
                  <DesktopActions
                    editing={editing}
                    busy={aliasesBusy}
                    canSave={aliasesEditName.trim().length > 0}
                    onSave={saveAliasRow}
                    onCancel={cancelAliasEdit}
                    onEdit={() => startAliasEdit(idx)}
                    onDelete={() => deleteAliasRow(idx)}
                  />
                </tr>
              );
            })}
            {aliasRules.length === 0 && (
              <AdminTableEmptyRow colSpan={3}>No model display names configured.</AdminTableEmptyRow>
            )}
          </AdminTableBody>
        </AdminTable>
        <AdminMobileCards>
          {aliasRules.map((rule, idx) => {
            const editing = aliasesEditingIdx === idx;
            return (
              <AdminMobileCard key={idx}>
                <div className="flex justify-between items-start gap-2 mb-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-gray-500">Display name</p>
                    {editing ? (
                      <input
                        value={aliasesEditName}
                        onChange={(e) => setAliasesEditName(e.target.value)}
                        placeholder="Display name (e.g. Claude Sonnet 4.6)"
                        className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <p className="mt-0.5 text-sm text-gray-900">
                        {rule.name || <span className="text-gray-400">(unnamed)</span>}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <MobileActions
                      editing={editing}
                      busy={aliasesBusy}
                      canSave={aliasesEditName.trim().length > 0}
                      onSave={saveAliasRow}
                      onCancel={cancelAliasEdit}
                      onEdit={() => startAliasEdit(idx)}
                      onDelete={() => deleteAliasRow(idx)}
                    />
                  </div>
                </div>
                <div>
                  <p className="text-xs text-gray-500">Matches</p>
                  {editing ? (
                    <input
                      value={aliasesEditValues}
                      onChange={(e) => setAliasesEditValues(e.target.value)}
                      placeholder="matches, comma separated (e.g. claude-sonnet-4-6, anthropic/claude-sonnet-4-6)"
                      spellCheck={false}
                      className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 font-mono text-base md:text-sm focus:border-blue-500 focus:outline-none"
                    />
                  ) : (
                    <p className="mt-0.5 font-mono text-xs text-gray-600 break-all">{rule.aliases}</p>
                  )}
                </div>
              </AdminMobileCard>
            );
          })}
          {aliasRules.length === 0 && (
            <AdminMobileEmpty>No model display names configured.</AdminMobileEmpty>
          )}
        </AdminMobileCards>
        <button
          type="button"
          onClick={addAliasRow}
          disabled={aliasesEditingIdx !== null}
          className="rounded border border-gray-300 px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50 min-h-[40px] md:min-h-0"
        >
          + Add row
        </button>

        {aliasesError && (
          <div className="mt-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-600">
            {aliasesError}
          </div>
        )}
      </div>

      <div className="mt-8 border-t border-gray-100 pt-6">
        <h3 className="mb-1 text-base font-semibold text-gray-900">
          Agent Display Names
        </h3>
        <p className="mb-4 text-sm text-gray-500">
          Map client user-agents to a display name for the Agent dimension.
          Each row: a display name and comma-separated matches (UA tokens — the text
          before the first <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">/</code> in
          the user agent, e.g.{" "}
          <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">claude-cli</code>{" "}
          from <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">claude-cli/2.1.5 (external, cli)</code>).
          Matching is case-insensitive and manual aliases take priority over
          the built-in mapping. Records with no user agent are shown as{" "}
          {"(unknown)"}.
        </p>

        <AdminTable>
          <AdminTableHead
            columns={[
              { label: "Display name" },
              { label: "Matches" },
              { label: "Actions", align: "right" },
            ]}
          />
          <AdminTableBody>
            {agentRules.map((rule, idx) => {
              const editing = agentEditingIdx === idx;
              return (
                <tr key={idx}>
                  <AdminTd>
                    {editing ? (
                      <input
                        value={agentEditName}
                        onChange={(e) => setAgentEditName(e.target.value)}
                        placeholder="Display name (e.g. Claude Code)"
                        className="w-full rounded border border-gray-300 px-2 py-1 text-base md:text-xs focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <span className="text-sm text-gray-900">
                        {rule.name || <span className="text-gray-400">(unnamed)</span>}
                      </span>
                    )}
                  </AdminTd>
                  <AdminTd>
                    {editing ? (
                      <input
                        value={agentEditValues}
                        onChange={(e) => setAgentEditValues(e.target.value)}
                        placeholder="matches, comma separated (e.g. claude-cli, claude-code-cli)"
                        spellCheck={false}
                        className="w-full rounded border border-gray-300 px-2 py-1 font-mono text-base md:text-xs focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <span className="font-mono text-xs text-gray-600 break-all">{rule.aliases}</span>
                    )}
                  </AdminTd>
                  <DesktopActions
                    editing={editing}
                    busy={agentAliasesBusy}
                    canSave={agentEditName.trim().length > 0}
                    onSave={saveAgentRow}
                    onCancel={cancelAgentEdit}
                    onEdit={() => startAgentEdit(idx)}
                    onDelete={() => deleteAgentRow(idx)}
                  />
                </tr>
              );
            })}
            {agentRules.length === 0 && (
              <AdminTableEmptyRow colSpan={3}>No agent display names configured.</AdminTableEmptyRow>
            )}
          </AdminTableBody>
        </AdminTable>
        <AdminMobileCards>
          {agentRules.map((rule, idx) => {
            const editing = agentEditingIdx === idx;
            return (
              <AdminMobileCard key={idx}>
                <div className="flex justify-between items-start gap-2 mb-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-gray-500">Display name</p>
                    {editing ? (
                      <input
                        value={agentEditName}
                        onChange={(e) => setAgentEditName(e.target.value)}
                        placeholder="Display name (e.g. Claude Code)"
                        className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <p className="mt-0.5 text-sm text-gray-900">
                        {rule.name || <span className="text-gray-400">(unnamed)</span>}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <MobileActions
                      editing={editing}
                      busy={agentAliasesBusy}
                      canSave={agentEditName.trim().length > 0}
                      onSave={saveAgentRow}
                      onCancel={cancelAgentEdit}
                      onEdit={() => startAgentEdit(idx)}
                      onDelete={() => deleteAgentRow(idx)}
                    />
                  </div>
                </div>
                <div>
                  <p className="text-xs text-gray-500">Matches</p>
                  {editing ? (
                    <input
                      value={agentEditValues}
                      onChange={(e) => setAgentEditValues(e.target.value)}
                      placeholder="matches, comma separated (e.g. claude-cli, claude-code-cli)"
                      spellCheck={false}
                      className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 font-mono text-base md:text-sm focus:border-blue-500 focus:outline-none"
                    />
                  ) : (
                    <p className="mt-0.5 font-mono text-xs text-gray-600 break-all">{rule.aliases}</p>
                  )}
                </div>
              </AdminMobileCard>
            );
          })}
          {agentRules.length === 0 && (
            <AdminMobileEmpty>No agent display names configured.</AdminMobileEmpty>
          )}
        </AdminMobileCards>
        <button
          type="button"
          onClick={addAgentRow}
          disabled={agentEditingIdx !== null}
          className="rounded border border-gray-300 px-3 py-2 text-sm text-gray-600 hover:bg-gray-50 disabled:opacity-50 min-h-[40px] md:min-h-0"
        >
          + Add row
        </button>

        <div className="mt-6">
          <h4 className="mb-1 text-sm font-medium text-gray-700">
            Observed user agents
          </h4>
          <p className="mb-3 text-xs text-gray-400">
            UA tokens seen in your records and how each resolves.{" "}
            <span className="rounded bg-blue-50 px-1.5 py-0.5 text-blue-600">manual</span>{" "}
            = matched a rule above,{" "}
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500">built-in</span>{" "}
            = automatic known-tool mapping,{" "}
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-gray-400">as-is</span>{" "}
            = shown unchanged.
          </p>
          <AdminTable>
            <AdminTableHead
              columns={[
                { label: "Agent" },
                { label: "UA token" },
                { label: "Source", align: "right" },
              ]}
            />
            <AdminTableBody>
              {observedAgents.map((o) => (
                <tr key={o.token}>
                  <AdminTd>
                    {editingObserved === o.token ? (
                      <input
                        value={editingObservedName}
                        onChange={(e) => setEditingObservedName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") adoptObservedAgent(o.token, editingObservedName);
                          if (e.key === "Escape") setEditingObserved(null);
                        }}
                        placeholder="Display name"
                        autoFocus
                        className="w-full rounded border border-gray-300 px-2 py-1 text-base md:text-xs focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <span className="text-sm text-gray-600">{o.name}</span>
                    )}
                  </AdminTd>
                  <AdminTd>
                    <code className="font-mono text-xs text-gray-600 break-all">{o.token}</code>
                  </AdminTd>
                  <AdminTd align="right" className="whitespace-nowrap">
                    {editingObserved === o.token ? (
                      <>
                        <button
                          type="button"
                          onClick={() => adoptObservedAgent(o.token, editingObservedName)}
                          disabled={agentAliasesBusy || !editingObservedName.trim()}
                          className={linkAction.primary}
                        >
                          {agentAliasesBusy ? "Saving…" : "Apply"}
                        </button>
                        {" · "}
                        <button
                          type="button"
                          onClick={() => setEditingObserved(null)}
                          disabled={agentAliasesBusy}
                          className={linkAction.neutral}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <div className="flex items-center justify-end gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-xs ${
                            o.source === "manual"
                              ? "bg-blue-50 text-blue-600"
                              : o.source === "builtin"
                                ? "bg-gray-100 text-gray-500"
                                : "bg-gray-100 text-gray-400"
                          }`}
                        >
                          {o.source}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingObserved(o.token);
                            setEditingObservedName(o.name);
                          }}
                          disabled={agentAliasesBusy}
                          className={linkAction.primary}
                        >
                          Edit
                        </button>
                      </div>
                    )}
                  </AdminTd>
                </tr>
              ))}
              {observedAgents.length === 0 && (
                <AdminTableEmptyRow colSpan={3}>No user agents recorded yet.</AdminTableEmptyRow>
              )}
            </AdminTableBody>
          </AdminTable>
          <AdminMobileCards>
            {observedAgents.map((o) => (
              <AdminMobileCard key={o.token}>
                {editingObserved === o.token ? (
                  <>
                    <input
                      value={editingObservedName}
                      onChange={(e) => setEditingObservedName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") adoptObservedAgent(o.token, editingObservedName);
                        if (e.key === "Escape") setEditingObserved(null);
                      }}
                      placeholder="Display name"
                      autoFocus
                      className="w-full rounded border border-gray-300 px-2 py-1.5 text-base focus:border-blue-500 focus:outline-none"
                    />
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() => adoptObservedAgent(o.token, editingObservedName)}
                        disabled={agentAliasesBusy || !editingObservedName.trim()}
                        className={pillAction.primary}
                      >
                        {agentAliasesBusy ? "Saving…" : "Apply"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingObserved(null)}
                        disabled={agentAliasesBusy}
                        className={pillAction.neutral}
                      >
                        Cancel
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      <p className="min-w-0 text-sm text-gray-600">{o.name}</p>
                      <div className="flex shrink-0 items-center gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 text-xs ${
                            o.source === "manual"
                              ? "bg-blue-50 text-blue-600"
                              : o.source === "builtin"
                                ? "bg-gray-100 text-gray-500"
                                : "bg-gray-100 text-gray-400"
                          }`}
                        >
                          {o.source}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingObserved(o.token);
                            setEditingObservedName(o.name);
                          }}
                          disabled={agentAliasesBusy}
                          className={pillAction.primary}
                        >
                          Edit
                        </button>
                      </div>
                    </div>
                    <code className="mt-1 block font-mono text-xs text-gray-600 break-all">{o.token}</code>
                  </>
                )}
              </AdminMobileCard>
            ))}
            {observedAgents.length === 0 && (
              <AdminMobileEmpty>No user agents recorded yet.</AdminMobileEmpty>
            )}
          </AdminMobileCards>
          <p className="text-xs text-gray-400">
            Editing a built-in or as-is row adds it to the manual rules above;
            editing a manual row renames its rule. Changes apply immediately.
          </p>
        </div>

        {agentAliasesError && (
          <div className="mt-3 rounded border border-red-200 bg-red-50 p-3 text-sm text-red-600">
            {agentAliasesError}
          </div>
        )}
      </div>
      {confirmDialog}
    </div>
  );
}