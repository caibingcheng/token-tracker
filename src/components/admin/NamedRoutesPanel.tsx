"use client";

// Named Routes 管理：一个命名路由 = 虚拟名 + 协议 → 目标池（多目标 failover 链）+ 可选分类器。
// classifierKind='priority' = 无 LLM 分类器（链首 = 首个健康目标，按 priority，零 LLM 开销）；
// 'model' = LLM 分类器从目标池选链首（每 session 一次）。与同名自动路由互斥：命名路由完全替代它。
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/client/api-client";
import type { Protocol } from "@/lib/gateway/model-router";
import { CopyableCode } from "./CopyableCode";
import { useConfirm } from "./ConfirmDialog";
import {
  AdminMobileCard,
  AdminMobileCards,
  AdminTable,
  AdminTableBody,
  AdminTableCard,
  AdminTableEmptyRow,
  AdminTableHead,
  AdminTd,
} from "./table";
import { linkAction, pillAction, statusChip } from "./buttons";

interface TargetRow {
  id: number;
  upstreamId: number | null; // null = auto 目标（按路由解析）
  upstreamName: string; // auto 目标 = "(auto)"；upstream 被删 = "(deleted)"
  upstreamProtocol: Protocol | null; // auto 目标 = null
  targetModel: string;
  description: string | null;
  priority: number;
}

interface NamedRouteRow {
  id: number;
  name: string;
  protocol: Protocol;
  instruction: string;
  classifierUpstreamId: number;
  classifierUpstreamName: string;
  classifierModel: string;
  classifierKind: "model" | "priority";
  enabled: boolean;
  targets: TargetRow[];
  createdAt: string;
}

// 规则分类器选项的内置 key（非 upstreamId 格式）
const RULE_CLASSIFIER = "rule";

interface UpstreamRow {
  id: number;
  name: string;
  protocol: Protocol;
  enabled: boolean;
  enabledModels?: string[];
  deviceOnly?: boolean;
}

interface RouteTargetOption {
  upstreamId: number;
  upstreamName: string;
  upstreamProtocol: Protocol;
  model: string;
}

const protocolBadgeClass = (protocol: Protocol): string =>
  protocol === "openai"
    ? "border-gray-200 text-gray-600"
    : protocol === "anthropic"
      ? "border-orange-200 text-orange-600"
      : "border-blue-200 text-blue-600";

export default function NamedRoutesPanel({ onChanged }: { onChanged?: () => void }) {
  const [rows, setRows] = useState<NamedRouteRow[]>([]);
  const [routeTargets, setRouteTargets] = useState<RouteTargetOption[]>([]);
  // device-only providers 可作命名路由目标，但不能作 LLM 分类器
  const [classifierTargets, setClassifierTargets] = useState<RouteTargetOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("openai");
  const [instruction, setInstruction] = useState("");
  // 分类器："rule" = 规则分类器（无 LLM）；否则 = 所选 upstream id（模型可自由输入）
  const [classifierUpstreamId, setClassifierUpstreamId] = useState<number | typeof RULE_CLASSIFIER>(
    RULE_CLASSIFIER
  );
  const [classifierModel, setClassifierModel] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // 新建时可一并给出首个目标（无分类器命名路由的一步到位路径）
  const [firstUpstreamId, setFirstUpstreamId] = useState<number | "">("");
  const [firstModel, setFirstModel] = useState("");
  const [firstDescription, setFirstDescription] = useState("");
  const [firstPriority, setFirstPriority] = useState("0");

  const [busyId, setBusyId] = useState<number | null>(null);
  const [confirm, confirmDialog] = useConfirm();
  // 同步 in-flight guard：busyId 是 state，同一渲染帧内连按 Enter 时闭包仍读到旧值，
  // 只靠 disabled 拦不住重复 PATCH
  const inFlight = useRef(new Set<number>());
  // 展开行的编辑草稿（同时只有一行展开，draft 全局复用），展开时在 toggleExpanded 里初始化
  const [nameDraft, setNameDraft] = useState("");
  const [instructionDraft, setInstructionDraft] = useState("");
  const [classifierDraftUpstreamId, setClassifierDraftUpstreamId] = useState<
    number | typeof RULE_CLASSIFIER
  >(RULE_CLASSIFIER);
  const [classifierDraftModel, setClassifierDraftModel] = useState("");
  const [expandedRouteId, setExpandedRouteId] = useState<number | null>(null);
  const [editingTarget, setEditingTarget] = useState<{
    id: number;
    targetModel: string;
    description: string;
    priority: string;
  } | null>(null);

  // 新增目标表单（属于 expandedRouteId 指向的路由）
  const [targetUpstreamId, setTargetUpstreamId] = useState<number | "">("");
  const [targetModel, setTargetModel] = useState("");
  const [targetDescription, setTargetDescription] = useState("");
  const [targetPriority, setTargetPriority] = useState("0");
  const [addingTarget, setAddingTarget] = useState(false);

  const load = useCallback(async () => {
    try {
      const [routeRes, upRes] = await Promise.all([
        apiFetch("/api/admin/named-routes"),
        apiFetch("/api/admin/upstreams"),
      ]);
      const routeJson = await routeRes.json();
      const upJson = await upRes.json();
      if (routeJson.success) setRows(routeJson.data);
      if (upJson.success) {
        const ups = upJson.data as UpstreamRow[];
        const targets: RouteTargetOption[] = [];
        const nonDeviceOnlyTargets: RouteTargetOption[] = [];
        for (const u of ups) {
          if (!u.enabled) continue;
          for (const m of u.enabledModels ?? []) {
            if (m.endsWith("*")) continue;
            const item = {
              upstreamId: u.id,
              upstreamName: u.name,
              upstreamProtocol: u.protocol,
              model: m,
            };
            targets.push(item);
            if (!u.deviceOnly) nonDeviceOnlyTargets.push(item);
          }
        }
        setRouteTargets(targets);
        setClassifierTargets(nonDeviceOnlyTargets);
      }
      setError(null);
    } catch {
      setError("Network error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const isRuleClassifier = classifierUpstreamId === RULE_CLASSIFIER;

  // 不按协议过滤：管理员可为 openai 路由选 anthropic family 的上游（如 relay 同时接受
  // 多种风格），协议不一致由选项里的家族标注提示（软提示，不拦截）
  const upstreamOptionsForProtocol = (_proto: Protocol) =>
    Array.from(new Map(routeTargets.map((t) => [t.upstreamId, t])).values());

  const classifierUpstreamOptions = () =>
    Array.from(new Map(classifierTargets.map((t) => [t.upstreamId, t])).values());

  const modelCandidatesFor = (upstreamId: number | ""): string[] =>
    upstreamId === "" ? [] : routeTargets.filter((t) => t.upstreamId === upstreamId).map((t) => t.model);

  // 写操作成功后联动父级（ModelsPanel 的路由表/模拟器数据源）
  const reload = async () => {
    await load();
    onChanged?.();
  };

  const createRoute = async () => {
    if (!name.trim() || (!isRuleClassifier && !classifierModel.trim())) return;
    if (firstUpstreamId !== "" && !firstModel.trim()) {
      setError("Target model is required when a provider is selected");
      return;
    }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        protocol,
        instruction: isRuleClassifier ? "" : instruction.trim(),
        classifierKind: isRuleClassifier ? "priority" : "model",
        ...(isRuleClassifier
          ? {}
          : {
              classifierUpstreamId: classifierUpstreamId as number,
              classifierModel: classifierModel.trim(),
            }),
      };
      if (firstModel.trim()) {
        // provider 省略 = auto 目标：按 model 走路由解析（命名路由嵌套 > 自动路由候选池）
        payload.target = {
          ...(firstUpstreamId !== "" ? { upstreamId: firstUpstreamId } : {}),
          targetModel: firstModel.trim(),
          description: firstDescription.trim() || undefined,
          priority: firstPriority.trim() === "" ? 0 : Number(firstPriority),
        };
      }
      const res = await apiFetch("/api/admin/named-routes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (json.success) {
        setName("");
        setInstruction("");
        setClassifierUpstreamId(RULE_CLASSIFIER);
        setClassifierModel("");
        setFirstUpstreamId("");
        setFirstModel("");
        setFirstDescription("");
        setFirstPriority("0");
        await reload();
      } else {
        setError(json.error || "Failed to create named route");
      }
    } catch {
      setError("Network error");
    } finally {
      setSubmitting(false);
    }
  };

  const patchRoute = async (id: number, payload: Record<string, unknown>) => {
    if (inFlight.current.has(id)) return false;
    inFlight.current.add(id);
    setBusyId(id);
    try {
      const res = await apiFetch(`/api/admin/named-routes/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (json.success) {
        await reload();
        return true;
      }
      setError(json.error || "Failed to update named route");
      return false;
    } catch {
      setError("Network error");
      return false;
    } finally {
      inFlight.current.delete(id);
      setBusyId(null);
    }
  };

  const toggleEnabled = (row: NamedRouteRow) => patchRoute(row.id, { enabled: !row.enabled });

  // 展开区统一保存：name / instruction / classifier 一个 PATCH 提交；
  // name+protocol 为 UNIQUE 身份键，改名冲突后端 409，保留草稿并报错
  const saveRouteConfig = async (row: NamedRouteRow) => {
    const nextName = nameDraft.trim();
    if (!nextName) {
      setError("Name is required");
      return;
    }
    const isRule = classifierDraftUpstreamId === RULE_CLASSIFIER;
    if (!isRule && !classifierDraftModel.trim()) {
      setError("Classifier model is required");
      return;
    }
    await patchRoute(row.id, {
      name: nextName,
      instruction: instructionDraft,
      classifierKind: isRule ? "priority" : "model",
      ...(isRule
        ? {}
        : {
            classifierUpstreamId: classifierDraftUpstreamId as number,
            classifierModel: classifierDraftModel.trim(),
          }),
    });
  };

  const deleteRoute = async (row: NamedRouteRow) => {
    const ok = await confirm({
      title: "Delete named route",
      tone: "danger",
      confirmLabel: "Delete",
      message: (
        <p>
          Delete named route{" "}
          <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">{row.name}</code> (
          {row.protocol}) and all of its targets? Requests using this route name will fall back to
          the auto-routed providers (or fail if none match).
        </p>
      ),
    });
    if (!ok) return;
    try {
      const res = await apiFetch(`/api/admin/named-routes/${row.id}`, { method: "DELETE" });
      const json = await res.json();
      if (json.success) await reload();
      else setError(json.error || "Failed to delete named route");
    } catch {
      setError("Network error");
    }
  };

  const addTarget = async (row: NamedRouteRow) => {
    if (!targetModel.trim()) return;
    setAddingTarget(true);
    try {
      const res = await apiFetch(`/api/admin/named-routes/${row.id}/targets`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(targetUpstreamId !== "" ? { upstreamId: targetUpstreamId } : {}),
          targetModel: targetModel.trim(),
          description: targetDescription.trim() || undefined,
          priority: targetPriority.trim() === "" ? 0 : Number(targetPriority),
        }),
      });
      const json = await res.json();
      if (json.success) {
        setTargetUpstreamId("");
        setTargetModel("");
        setTargetDescription("");
        setTargetPriority("0");
        await reload();
      } else {
        setError(json.error || "Failed to add target");
      }
    } catch {
      setError("Network error");
    } finally {
      setAddingTarget(false);
    }
  };

  const saveTarget = async (row: NamedRouteRow) => {
    if (!editingTarget) return;
    const priority = Number(editingTarget.priority);
    if (!Number.isInteger(priority) || priority < 0) {
      setError("Priority must be a non-negative integer");
      return;
    }
    if (!editingTarget.targetModel.trim()) {
      setError("Target model cannot be empty");
      return;
    }
    setBusyId(editingTarget.id);
    try {
      const res = await apiFetch(`/api/admin/named-routes/${row.id}/targets/${editingTarget.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          targetModel: editingTarget.targetModel.trim(),
          description: editingTarget.description.trim() || null,
          priority,
        }),
      });
      const json = await res.json();
      if (json.success) {
        setEditingTarget(null);
        await reload();
      } else {
        setError(json.error || "Failed to update target");
      }
    } catch {
      setError("Network error");
    } finally {
      setBusyId(null);
    }
  };

  const deleteTarget = async (row: NamedRouteRow, target: TargetRow) => {
    const ok = await confirm({
      title: "Delete target",
      tone: "danger",
      confirmLabel: "Delete",
      message: (
        <p>
          Delete target{" "}
          <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">
            {target.upstreamName} → {target.targetModel}
          </code>{" "}
          from route <code className="rounded bg-gray-100 px-1 py-0.5 text-xs">{row.name}</code>? The
          remaining targets keep serving it.
        </p>
      ),
    });
    if (!ok) return;
    try {
      const res = await apiFetch(`/api/admin/named-routes/${row.id}/targets/${target.id}`, {
        method: "DELETE",
      });
      const json = await res.json();
      if (json.success) await reload();
      else setError(json.error || "Failed to delete target");
    } catch {
      setError("Network error");
    }
  };

  const toggleExpanded = (id: number) => {
    const next = expandedRouteId === id ? null : id;
    setExpandedRouteId(next);
    if (next !== null) {
      // 初始化展开行的编辑草稿；折叠不保留未保存的修改
      const row = rows.find((r) => r.id === next);
      if (row) {
        setNameDraft(row.name);
        setInstructionDraft(row.instruction);
        setClassifierDraftUpstreamId(
          row.classifierKind === "priority" ? RULE_CLASSIFIER : row.classifierUpstreamId
        );
        setClassifierDraftModel(row.classifierModel);
      }
    }
    setEditingTarget(null);
    setTargetUpstreamId("");
    setTargetModel("");
    setTargetDescription("");
    setTargetPriority("0");
  };

  const targetActions = (row: NamedRouteRow, target: TargetRow, compact: boolean) => {
    const editing = editingTarget?.id === target.id;
    const act = compact ? pillAction : linkAction;
    // 桌面端按钮靠最右（与 Model Pricing 一致）；移动端卡片内保持左对齐
    const wrap = compact ? "flex flex-wrap items-center gap-2" : "flex items-center justify-end gap-2";
    if (editing) {
      return (
        <div className={wrap}>
          <button
            type="button"
            onClick={() => saveTarget(row)}
            disabled={busyId === target.id}
            className={act.primary}
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => setEditingTarget(null)}
            className={act.neutral}
          >
            Cancel
          </button>
        </div>
      );
    }
    return (
      <div className={wrap}>
        <button
          type="button"
          onClick={() =>
            setEditingTarget({
              id: target.id,
              targetModel: target.targetModel,
              description: target.description ?? "",
              priority: String(target.priority),
            })
          }
          className={act.primary}
        >
          Edit
        </button>
        <button
          type="button"
          onClick={() => deleteTarget(row, target)}
          className={act.danger}
        >
          Delete
        </button>
      </div>
    );
  };

  return (
    <AdminTableCard title={<h2 className="text-base font-semibold">Named Routes</h2>}>
      {error && <p className="mb-3 text-sm text-red-600">{error}</p>}

      {/* 新建命名路由 */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-[1.4fr_100px_1fr_1.4fr]">
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">Route Name</label>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Virtual name clients request (e.g. cheap / precise)"
            className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">Protocol</label>
          <select
            value={protocol}
            onChange={(e) => {
              setProtocol(e.target.value as Protocol);
              setFirstUpstreamId("");
              setFirstModel("");
            }}
            className="w-full rounded border border-gray-300 bg-white px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          >
            <option value="openai">openai</option>
            <option value="anthropic">anthropic</option>
            <option value="gemini">gemini</option>
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">Classifier Provider</label>
          <select
            value={classifierUpstreamId}
            onChange={(e) => {
              const v = e.target.value;
              setClassifierUpstreamId(v === RULE_CLASSIFIER ? RULE_CLASSIFIER : Number(v));
              setClassifierModel("");
            }}
            className="w-full rounded border border-gray-300 bg-white px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          >
            <option value={RULE_CLASSIFIER}>Rule — priority &amp; availability (no LLM)</option>
            {classifierUpstreamOptions().map((t) => (
              <option key={t.upstreamId} value={t.upstreamId}>
                {t.upstreamName}
                {t.upstreamProtocol !== protocol && ` [${t.upstreamProtocol}]`}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">Classifier Model</label>
          <input
            value={classifierModel}
            onChange={(e) => setClassifierModel(e.target.value)}
            disabled={isRuleClassifier}
            placeholder="e.g. typesafe/jev-latest"
            list="named-route-classifier-models"
            autoComplete="off"
            className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:text-gray-400"
          />
          <datalist id="named-route-classifier-models">
            {modelCandidatesFor(isRuleClassifier ? "" : classifierUpstreamId).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          {!isRuleClassifier && (
            <p className="mt-1 text-[11px] text-gray-400">
              Requires a decision model (e.g. typesafe/jev-*): the classifier sends a typed choice
              request to the provider&apos;s /v1/systemone endpoint.
            </p>
          )}
        </div>
      </div>

      <div className="mt-3">
        <label className="mb-1 block text-xs font-medium text-gray-700">
          Instruction{" "}
          <span className="font-normal text-gray-400">(decision prompt for the LLM classifier)</span>
        </label>
        <textarea
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          rows={2}
          disabled={isRuleClassifier}
          placeholder="e.g. Route simple, low-stakes requests to the cheap tier; complex reasoning or long-context tasks to the precise tier."
          className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:text-gray-400"
        />
      </div>

      {/* 首个目标（可选，与路由同建） */}
      <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[1fr_1fr_1.6fr_80px_auto]">
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">
            First Target Provider <span className="font-normal text-gray-400">(optional)</span>
          </label>
          <select
            value={firstUpstreamId}
            onChange={(e) => {
              setFirstUpstreamId(e.target.value === "" ? "" : Number(e.target.value));
              setFirstModel("");
            }}
            className="w-full rounded border border-gray-300 bg-white px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none"
          >
            <option value="">Auto (route by model name)</option>
            {upstreamOptionsForProtocol(protocol).map((t) => (
              <option key={t.upstreamId} value={t.upstreamId}>
                {t.upstreamName}
                {t.upstreamProtocol !== protocol && ` [${t.upstreamProtocol}]`}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">Target Model</label>
          <input
            value={firstModel}
            onChange={(e) => setFirstModel(e.target.value)}
            placeholder="Model name (resolved via routing when provider is Auto)"
            list="named-route-first-models"
            className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none disabled:opacity-50"
          />
          <datalist id="named-route-first-models">
            {modelCandidatesFor(firstUpstreamId).map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">
            Description <span className="font-normal text-gray-400">(for the classifier)</span>
          </label>
          <input
            value={firstDescription}
            onChange={(e) => setFirstDescription(e.target.value)}
            placeholder="e.g. cheap tier, simple Q&A"
            className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-700">Priority</label>
          <input
            value={firstPriority}
            onChange={(e) => setFirstPriority(e.target.value)}
            type="number"
            min={0}
            className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none"
          />
        </div>
        <div className="flex items-end">
          <button
            type="button"
            onClick={createRoute}
            disabled={!name.trim() || (!isRuleClassifier && !classifierModel.trim()) || submitting}
            className="w-full rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 md:w-auto min-h-[40px] md:min-h-0"
          >
            {submitting ? "Adding…" : "Add Route"}
          </button>
        </div>
      </div>

      {/* 列表：桌面 table + 移动端卡片 */}
      {loading ? (
        <p className="mt-4 text-sm text-gray-400">Loading…</p>
      ) : (
        <div className="mt-4 space-y-3">
          {rows.length === 0 && <p className="text-sm text-gray-400">No named routes</p>}
          {rows.map((row) => (
            <div key={row.id} className="rounded-lg border border-gray-200">
              {/* 概要行：点击整行展开/折叠（与 ModelsPanel 路由表交互一致），行内按钮 stopPropagation */}
              <div
                className="flex cursor-pointer flex-wrap items-center gap-2 px-4 py-3 hover:bg-gray-50"
                onClick={() => toggleExpanded(row.id)}
              >
                <CopyableCode className="text-xs font-medium">{row.name}</CopyableCode>
                <span className={`rounded border px-1.5 py-0.5 text-[10px] ${protocolBadgeClass(row.protocol)}`}>
                  {row.protocol}
                </span>
                {row.classifierKind === "priority" ? (
                  <span
                    className="rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] text-indigo-700"
                    title="Rule classifier: chain head = first healthy target by priority; zero LLM cost"
                  >
                    classifier: rule (priority &amp; availability)
                  </span>
                ) : (
                  <span className="text-xs text-gray-500">
                    classifier: {row.classifierUpstreamName} / {row.classifierModel}
                  </span>
                )}
                <span
                  className={`text-xs ${row.targets.length > 1 ? "text-gray-500" : "text-amber-600"}`}
                  title={row.targets.length > 1 ? undefined : "≤1 target: no classifier call needed"}
                >
                  {row.targets.length} targets
                </span>
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  <span className={row.enabled ? statusChip.on : statusChip.off}>
                    {row.enabled ? "enabled" : "disabled"}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleEnabled(row);
                    }}
                    disabled={busyId === row.id}
                    className={pillAction.neutral}
                  >
                    {row.enabled ? "Disable" : "Enable"}
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteRoute(row);
                    }}
                    className={pillAction.danger}
                  >
                    Delete
                  </button>
                  <span className="text-xs text-gray-400">
                    {expandedRouteId === row.id ? "▲" : "▼"}
                  </span>
                </div>
              </div>
              {/* 目标池编辑区 */}
              {expandedRouteId === row.id && (
                <div className="border-t border-gray-100 px-4 py-3">
                  {/* 配置表单：样式与新建 Named Route 表单一致，直接编辑后统一 Save */}
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-[1.4fr_100px_1fr_1.4fr]">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-gray-700">Route Name</label>
                      <input
                        value={nameDraft}
                        onChange={(e) => setNameDraft(e.target.value)}
                        disabled={busyId === row.id}
                        placeholder="Virtual name clients request"
                        className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:opacity-50"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-gray-700">Protocol</label>
                      <select
                        value={row.protocol}
                        disabled
                        className="w-full rounded border border-gray-300 bg-white px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none disabled:bg-gray-50 disabled:text-gray-400"
                      >
                        <option value={row.protocol}>{row.protocol}</option>
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-gray-700">Classifier Provider</label>
                      <select
                        value={classifierDraftUpstreamId}
                        onChange={(e) => {
                          const v = e.target.value;
                          setClassifierDraftUpstreamId(v === RULE_CLASSIFIER ? RULE_CLASSIFIER : Number(v));
                          setClassifierDraftModel("");
                        }}
                        className="w-full rounded border border-gray-300 bg-white px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                      >
                        <option value={RULE_CLASSIFIER}>Rule — priority &amp; availability (no LLM)</option>
                        {classifierUpstreamOptions().map((t) => (
                          <option key={t.upstreamId} value={t.upstreamId}>
                            {t.upstreamName}
                            {t.upstreamProtocol !== row.protocol && ` [${t.upstreamProtocol}]`}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-gray-700">Classifier Model</label>
                      <input
                        value={classifierDraftModel}
                        onChange={(e) => setClassifierDraftModel(e.target.value)}
                        disabled={classifierDraftUpstreamId === RULE_CLASSIFIER}
                        placeholder="e.g. typesafe/jev-latest"
                        list={`named-route-cls-models-${row.id}`}
                        autoComplete="off"
                        className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:text-gray-400"
                      />
                      <datalist id={`named-route-cls-models-${row.id}`}>
                        {modelCandidatesFor(
                          classifierDraftUpstreamId === RULE_CLASSIFIER ? "" : classifierDraftUpstreamId
                        ).map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                    </div>
                  </div>

                  <div className="mt-3">
                    <label className="mb-1 block text-xs font-medium text-gray-700">
                      Instruction{" "}
                      <span className="font-normal text-gray-400">(decision prompt for the classifier)</span>
                    </label>
                    <textarea
                      value={instructionDraft}
                      onChange={(e) => setInstructionDraft(e.target.value)}
                      rows={2}
                      disabled={classifierDraftUpstreamId === RULE_CLASSIFIER}
                      className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-gray-50 disabled:text-gray-400"
                    />
                  </div>

                  <div className="mt-3 flex justify-end">
                    <button
                      type="button"
                      onClick={() => saveRouteConfig(row)}
                      disabled={busyId === row.id}
                      className="min-h-[40px] rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 md:min-h-0"
                    >
                      {busyId === row.id ? "Saving…" : "Save"}
                    </button>
                  </div>
                  {row.targets.length === 0 && (
                    <p className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-700">
                      No targets: requests to this name return 502 named_route_unavailable. Add at least one.
                    </p>
                  )}
                  <AdminTable>
                    <AdminTableHead
                      columns={[
                        { label: "Provider" },
                        { label: "Model" },
                        { label: "Description" },
                        { label: "Priority" },
                        { label: "", align: "right" },
                      ]}
                    />
                    <AdminTableBody>
                      {row.targets.length === 0 && <AdminTableEmptyRow colSpan={5}>No targets</AdminTableEmptyRow>}
                      {row.targets.map((target) => {
                        const editing = editingTarget?.id === target.id;
                        return (
                          <tr key={target.id}>
                            <AdminTd>
                              <span className="text-xs font-medium">{target.upstreamName}</span>
                              {target.upstreamProtocol && (
                                <span
                                  className={`ml-1.5 rounded border px-1.5 py-0.5 text-[10px] ${protocolBadgeClass(target.upstreamProtocol)}`}
                                >
                                  {target.upstreamProtocol}
                                </span>
                              )}
                            </AdminTd>
                            <AdminTd>
                              {editing ? (
                                <input
                                  value={editingTarget!.targetModel}
                                  onChange={(e) =>
                                    setEditingTarget({ ...editingTarget!, targetModel: e.target.value })
                                  }
                                  className="w-40 rounded border border-gray-300 px-2 py-1 text-base md:text-xs focus:border-blue-500 focus:outline-none"
                                />
                              ) : (
                                <CopyableCode className="text-xs">{target.targetModel}</CopyableCode>
                              )}
                            </AdminTd>
                            <AdminTd>
                              {editing ? (
                                <input
                                  value={editingTarget!.description}
                                  onChange={(e) =>
                                    setEditingTarget({ ...editingTarget!, description: e.target.value })
                                  }
                                  className="w-56 rounded border border-gray-300 px-2 py-1 text-base md:text-xs focus:border-blue-500 focus:outline-none"
                                />
                              ) : (
                                <span className="text-xs text-gray-500">{target.description ?? "—"}</span>
                              )}
                            </AdminTd>
                            <AdminTd>
                              {editing ? (
                                <input
                                  value={editingTarget!.priority}
                                  onChange={(e) =>
                                    setEditingTarget({ ...editingTarget!, priority: e.target.value })
                                  }
                                  type="number"
                                  min={0}
                                  className="w-16 rounded border border-gray-300 px-2 py-1 text-base md:text-xs focus:border-blue-500 focus:outline-none"
                                />
                              ) : (
                                <span className="rounded bg-gray-50 px-1.5 py-0.5 text-xs text-gray-600">
                                  p{target.priority}
                                </span>
                              )}
                            </AdminTd>
                            <AdminTd align="right" className="whitespace-nowrap">
                              {targetActions(row, target, false)}
                            </AdminTd>
                          </tr>
                        );
                      })}
                    </AdminTableBody>
                  </AdminTable>

                  <AdminMobileCards>
                    {row.targets.length === 0 && <AdminMobileCard>No targets</AdminMobileCard>}
                    {row.targets.map((target) => {
                      const editing = editingTarget?.id === target.id;
                      return (
                        <AdminMobileCard key={target.id}>
                          <div className="mb-2 flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs text-gray-500">Provider</p>
                              <p className="text-sm font-medium">{target.upstreamName}</p>
                            </div>
                            {targetActions(row, target, true)}
                          </div>
                          <div className="grid grid-cols-2 gap-3">
                            <div className="col-span-2">
                              <p className="text-xs text-gray-500">Model</p>
                              {editing ? (
                                <input
                                  value={editingTarget!.targetModel}
                                  onChange={(e) =>
                                    setEditingTarget({ ...editingTarget!, targetModel: e.target.value })
                                  }
                                  className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm"
                                />
                              ) : (
                                <CopyableCode className="text-xs">{target.targetModel}</CopyableCode>
                              )}
                            </div>
                            <div className="col-span-2">
                              <p className="text-xs text-gray-500">Description</p>
                              {editing ? (
                                <input
                                  value={editingTarget!.description}
                                  onChange={(e) =>
                                    setEditingTarget({ ...editingTarget!, description: e.target.value })
                                  }
                                  className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm"
                                />
                              ) : (
                                <p className="text-sm text-gray-600">{target.description ?? "—"}</p>
                              )}
                            </div>
                            <div>
                              <p className="text-xs text-gray-500">Priority</p>
                              {editing ? (
                                <input
                                  value={editingTarget!.priority}
                                  onChange={(e) =>
                                    setEditingTarget({ ...editingTarget!, priority: e.target.value })
                                  }
                                  type="number"
                                  min={0}
                                  className="mt-1 w-full rounded border border-gray-300 px-2 py-1.5 text-base md:text-sm"
                                />
                              ) : (
                                <span className="rounded bg-gray-50 px-1.5 py-0.5 text-xs text-gray-600">
                                  p{target.priority}
                                </span>
                              )}
                            </div>
                          </div>
                        </AdminMobileCard>
                      );
                    })}
                  </AdminMobileCards>

                  {/* 新增 target */}
                  <div className="mt-3 grid grid-cols-1 gap-2 md:grid-cols-[1.2fr_1.2fr_2fr_80px_auto]">
                    <select
                      value={targetUpstreamId}
                      onChange={(e) => {
                        setTargetUpstreamId(e.target.value === "" ? "" : Number(e.target.value));
                        setTargetModel("");
                      }}
                      className="w-full rounded border border-gray-300 bg-white px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none"
                    >
                      <option value="">Auto (route by model name)</option>
                      {upstreamOptionsForProtocol(row.protocol).map((t) => (
                        <option key={t.upstreamId} value={t.upstreamId}>
                          {t.upstreamName}
                          {t.upstreamProtocol !== row.protocol && ` [${t.upstreamProtocol}]`}
                        </option>
                      ))}
                    </select>
                    <input
                      value={targetModel}
                      onChange={(e) => setTargetModel(e.target.value)}
                      placeholder="Model name (routing-resolved when provider is Auto)"
                      list={`named-route-models-${row.id}`}
                      className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none"
                    />
                    <datalist id={`named-route-models-${row.id}`}>
                      {modelCandidatesFor(targetUpstreamId).map((m) => (
                        <option key={m} value={m} />
                      ))}
                    </datalist>
                    <input
                      value={targetDescription}
                      onChange={(e) => setTargetDescription(e.target.value)}
                      placeholder="Characteristics for the classifier"
                      className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none"
                    />
                    <input
                      value={targetPriority}
                      onChange={(e) => setTargetPriority(e.target.value)}
                      type="number"
                      min={0}
                      placeholder="p"
                      className="w-full rounded border border-gray-300 px-3 py-2 text-base md:text-sm focus:border-blue-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => addTarget(row)}
                      disabled={!targetModel.trim() || addingTarget}
                      className="rounded bg-blue-600 px-3 py-2 text-sm text-white hover:bg-blue-700 disabled:opacity-50 min-h-[40px] md:min-h-0"
                    >
                      {addingTarget ? "Adding…" : "Add Target"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {confirmDialog}
    </AdminTableCard>
  );
}
