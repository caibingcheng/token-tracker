import { NextRequest, NextResponse } from "next/server";
import { desc, eq, count } from "drizzle-orm";
import { db, initDatabase, upstreamsTable, upstreamKeysTable } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import { withAuth } from "@/lib/auth/guard";
import {
  deriveProviderId,
  isProtocol,
  isValidProviderId,
  parseEnabledModels,
} from "@/lib/gateway/model-router";
import {
  isBalanceFetchMode,
  balanceAutoFetchOf,
  normalizeBalanceFetchMode,
} from "@/lib/gateway/balance";
import {
  validateUpstreamBaseUrl,
  validateProxyUrl,
  InvalidUpstreamUrlError,
  sanitizeProxyUrlForDisplay,
} from "@/lib/gateway/url-guard";
import { encryptSecret } from "@/lib/gateway/crypto";
import {
  isValidHeaderTransforms,
  normalizeHeaderTransforms,
  parseHeaderTransforms,
} from "@/lib/gateway/header-transforms";
import type { HeaderTransform } from "@/lib/gateway/header-transforms";
import {
  isValidModelProbeConfigs,
  isValidProbeConfig,
  parseModelProbeConfigs,
  parseProbeConfig,
  serializeModelProbeConfigs,
  serializeProbeConfig,
} from "@/lib/gateway/probe-config";
import {
  isValidClassifierModelEntry,
  parseClassifierModels,
  MAX_CLASSIFIER_MODELS_PER_UPSTREAM,
} from "@/lib/gateway/classifier/types";
import { healthTracker, decryptProxyUrl } from "@/lib/gateway/proxy-deps";
import { recordAuditLog, extractClientInfo } from "@/lib/admin/audit";
import {
  listAllBindings,
  listSealCountsByUpstream,
  resolveBindableDevices,
  setBindings,
} from "@/lib/device/upstream-bindings";
import { isReservedRemoteName, REMOTE_NAME_PREFIX } from "@/lib/ingest/validate";

const REMOTE_PREFIX_LABEL = REMOTE_NAME_PREFIX.slice(0, -1);

export const GET = withAuth(async () => {
  return withSkipCache(async () => {
    await initDatabase();
    // enabled 的排前面，组内按 priority（小者先）；disabled 沉到列表末尾
    const rows = await db
      .select()
      .from(upstreamsTable)
      .orderBy(desc(upstreamsTable.enabled), upstreamsTable.priority);
    const keyCounts = await db
      .select({ upstreamId: upstreamKeysTable.upstreamId, count: count() })
      .from(upstreamKeysTable)
      .groupBy(upstreamKeysTable.upstreamId);
    // 参与路由的 key 数（enabled=1）
    const activeKeyCounts = await db
      .select({ upstreamId: upstreamKeysTable.upstreamId, count: count() })
      .from(upstreamKeysTable)
      .where(eq(upstreamKeysTable.enabled, 1))
      .groupBy(upstreamKeysTable.upstreamId);

    const countMap = new Map<number, number>();
    for (const row of keyCounts) {
      countMap.set(row.upstreamId, row.count);
    }
    const activeCountMap = new Map<number, number>();
    for (const row of activeKeyCounts) {
      activeCountMap.set(row.upstreamId, row.count);
    }
    const [bindingsByUpstream, sealCountByUpstream] = await Promise.all([
      listAllBindings(),
      listSealCountsByUpstream(),
    ]);

    const data = [];
    for (const row of rows) {
      const proxyUrl = decryptProxyUrl(row.proxyUrlEncrypted);
      const deviceOnly = row.deviceOnly === 1;
      const boundDevices = (bindingsByUpstream.get(row.id) ?? []).map((d) => ({
        id: d.id,
        name: d.name,
        fingerprint: d.fingerprint,
        revoked: d.revokedAt !== null,
      }));
      const keyCount = countMap.get(row.id) || 0;
      const unrecoverable =
        deviceOnly &&
        (boundDevices.length === 0 || (keyCount > 0 && (sealCountByUpstream.get(row.id) || 0) === 0));
      data.push({
        id: row.id,
        name: row.name,
        protocol: row.protocol,
        baseUrl: row.baseUrl,
        enabledModels: parseEnabledModels(row.enabledModels),
        priority: row.priority,
        enabled: row.enabled === 1,
        healthCheckModel: row.healthCheckModel ?? null,
        unhealthy: !(await healthTracker.isHealthy(row.id)),
        modelUnhealthy: await healthTracker.listModelUnhealthy(row.id),
        // 探活状态（纯内存，重启后 null = 未探测；device-only 不参与探活）
        probe: deviceOnly ? null : healthTracker.getProbeStatus(row.id),
        keyCount,
        activeKeyCount: activeCountMap.get(row.id) || 0,
        deviceOnly,
        boundDevices,
        unrecoverable,
        balance: row.balance ?? null,
        balanceUpdatedAt: row.balanceUpdatedAt ?? null,
        balanceFetchMode: row.balanceFetchMode ?? "auto",
        balanceAutoFetch:
          deviceOnly
            ? false
            : balanceAutoFetchOf(
                normalizeBalanceFetchMode(row.balanceFetchMode),
                row.baseUrl,
                row.name
              ),
        hasProxy: proxyUrl !== null,
        proxyDisplay: proxyUrl ? sanitizeProxyUrlForDisplay(proxyUrl) : null,
        headerTransforms: parseHeaderTransforms(row.headerTransforms),
        probeConfig: parseProbeConfig(row.probeConfig),
        modelProbeConfigs: parseModelProbeConfigs(row.modelProbeConfigs),
        classifierModels: parseClassifierModels(row.classifierModels),
        providerId: row.providerId ?? deriveProviderId(row.name),
        useProviderIdPrefix: row.useProviderIdPrefix === 1,
        createdAt: row.createdAt,
      });
    }

    return NextResponse.json({ success: true, data });
  });
});

export const POST = withAuth(async (request: NextRequest) => {
  return withSkipCache(async () => {
    await initDatabase();
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: "Invalid JSON body" }, { status: 400 });
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const protocol = typeof body.protocol === "string" ? body.protocol : "";
    const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim().replace(/\/+$/, "") : "";

    if (!name || !protocol || !baseUrl) {
      return NextResponse.json(
        { success: false, error: "Missing required fields: name, protocol, baseUrl" },
        { status: 400 }
      );
    }
    if (isReservedRemoteName(name)) {
      return NextResponse.json(
        { success: false, error: `name cannot start with "${REMOTE_PREFIX_LABEL}"` },
        { status: 400 }
      );
    }
    if (!isProtocol(protocol)) {
      return NextResponse.json({ success: false, error: "Invalid protocol" }, { status: 400 });
    }
    try {
      await validateUpstreamBaseUrl(baseUrl);
    } catch (err) {
      if (err instanceof InvalidUpstreamUrlError) {
        return NextResponse.json({ success: false, error: err.message }, { status: 400 });
      }
      throw err;
    }

    // provider id：缺省/空串 → 由 name 推导（小写化，非字母数字转 '_'）；不做全局唯一校验
    const rawProviderId =
      typeof body.providerId === "string" ? body.providerId.trim() : "";
    if (body.providerId !== undefined && body.providerId !== null && typeof body.providerId !== "string") {
      return NextResponse.json({ success: false, error: "Invalid providerId" }, { status: 400 });
    }
    const providerId = rawProviderId === "" ? deriveProviderId(name) : rawProviderId;
    if (!isValidProviderId(providerId)) {
      return NextResponse.json(
        { success: false, error: "Invalid providerId: non-empty, <=64 chars, no '/' or whitespace" },
        { status: 400 }
      );
    }
    if (body.useProviderIdPrefix !== undefined && typeof body.useProviderIdPrefix !== "boolean") {
      return NextResponse.json(
        { success: false, error: "useProviderIdPrefix must be a boolean" },
        { status: 400 }
      );
    }
    const useProviderIdPrefix = body.useProviderIdPrefix === true;

    if (body.deviceOnly !== undefined && typeof body.deviceOnly !== "boolean") {
      return NextResponse.json(
        { success: false, error: "deviceOnly must be a boolean" },
        { status: 400 }
      );
    }
    const deviceOnly = body.deviceOnly === true;
    let bindableDevices: { id: number; publicKey: string }[] = [];
    if (deviceOnly) {
      const resolved = await resolveBindableDevices(body.deviceIds);
      if (!resolved.ok) {
        return NextResponse.json({ success: false, error: resolved.error }, { status: 400 });
      }
      bindableDevices = resolved.devices;
    }

    const enabledModels = Array.isArray(body.enabledModels)
      ? body.enabledModels.filter((m) => typeof m === "string")
      : [];
    const priority = Number.isFinite(Number(body.priority)) ? Number(body.priority) : 0;
    const enabled = body.enabled === undefined ? true : Boolean(body.enabled);
    const healthCheckModel =
      typeof body.healthCheckModel === "string" && body.healthCheckModel.trim() !== ""
        ? body.healthCheckModel.trim()
        : null;
    const balanceFetchMode = isBalanceFetchMode(body.balanceFetchMode)
      ? body.balanceFetchMode
      : body.balanceFetchMode === undefined
        ? "auto"
        : null;
    if (balanceFetchMode === null) {
      return NextResponse.json({ success: false, error: "Invalid balanceFetchMode" }, { status: 400 });
    }

    // 可选代理：string（校验后加密落库）或 undefined/空字符串（直连）
    let proxyUrlEncrypted: string | null = null;
    if (typeof body.proxyUrl === "string" && body.proxyUrl.trim() !== "") {
      try {
        await validateProxyUrl(body.proxyUrl);
      } catch (err) {
        if (err instanceof InvalidUpstreamUrlError) {
          return NextResponse.json({ success: false, error: err.message }, { status: 400 });
        }
        throw err;
      }
      proxyUrlEncrypted = encryptSecret(body.proxyUrl);
    }

    // 出站 header 变换：全量替换（省略 = []），仅格式校验（无语义黑名单）
    let headerTransforms: HeaderTransform[] = [];
    if (body.headerTransforms !== undefined) {
      if (!isValidHeaderTransforms(body.headerTransforms)) {
        return NextResponse.json(
          { success: false, error: "Invalid headerTransforms" },
          { status: 400 }
        );
      }
      headerTransforms = body.headerTransforms;
    }

    // 自定义探活端点（省略/null = 默认 chat → responses 双风格）
    let probeConfig: string | null = null;
    if (body.probeConfig !== undefined && body.probeConfig !== null) {
      if (!isValidProbeConfig(body.probeConfig)) {
        return NextResponse.json(
          { success: false, error: "Invalid probeConfig" },
          { status: 400 }
        );
      }
      probeConfig = serializeProbeConfig(body.probeConfig);
    }

    // per-model 探活端点（省略 = 无）：数组，每条 {model, path, body}，model 精确匹配
    let modelProbeConfigs: string | null = null;
    if (body.modelProbeConfigs !== undefined && body.modelProbeConfigs !== null) {
      if (!isValidModelProbeConfigs(body.modelProbeConfigs)) {
        return NextResponse.json(
          { success: false, error: "Invalid modelProbeConfigs" },
          { status: 400 }
        );
      }
      modelProbeConfigs = serializeModelProbeConfigs(body.modelProbeConfigs);
    }

    // 分类器模型声明（省略 = 无）：数组，每条 {model, type, maxInputTokens?, path?}
    let classifierModels: string | null = null;
    if (body.classifierModels !== undefined && body.classifierModels !== null) {
      if (
        !Array.isArray(body.classifierModels) ||
        body.classifierModels.length > MAX_CLASSIFIER_MODELS_PER_UPSTREAM ||
        !body.classifierModels.every(isValidClassifierModelEntry)
      ) {
        return NextResponse.json(
          { success: false, error: "Invalid classifierModels" },
          { status: 400 }
        );
      }
      classifierModels =
        body.classifierModels.length > 0 ? JSON.stringify(body.classifierModels) : null;
    }

    try {
      const result = await db
        .insert(upstreamsTable)
        .values({
          name,
          protocol,
          baseUrl,
          enabledModels: JSON.stringify(enabledModels),
          priority,
          enabled: enabled ? 1 : 0,
          healthCheckModel: deviceOnly ? null : healthCheckModel,
          balanceFetchMode: deviceOnly ? "none" : balanceFetchMode,
          proxyUrlEncrypted,
          headerTransforms: JSON.stringify(normalizeHeaderTransforms(headerTransforms)),
          probeConfig: deviceOnly ? null : probeConfig,
          modelProbeConfigs: deviceOnly ? null : modelProbeConfigs,
          classifierModels: deviceOnly ? null : classifierModels,
          providerId,
          useProviderIdPrefix: useProviderIdPrefix ? 1 : 0,
          deviceOnly: deviceOnly ? 1 : 0,
        })
        .returning();
      if (deviceOnly) {
        await setBindings(Number(result[0].id), bindableDevices.map((d) => d.id));
      }
      const { ip, userAgent } = extractClientInfo(request);
      await recordAuditLog({
        action: "upstream_created",
        targetType: "upstream",
        targetId: result[0].id,
        ip,
        userAgent,
        // 只记是否存在代理和绑定设备 id，不回显 proxyUrl（可含凭据）
        details: {
          name,
          protocol,
          hasProxy: proxyUrlEncrypted !== null,
          deviceOnly,
          ...(deviceOnly ? { deviceIds: bindableDevices.map((d) => d.id) } : {}),
        },
      });
      // best-effort：对新增 model 自动填充官方价（失败静默，不阻塞保存）
      const { autoFillForModels } = await import("@/lib/model-prices-service");
      autoFillForModels(enabledModels).catch(() => {});
      return NextResponse.json({ success: true, data: result[0] }, { status: 201 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) {
        return NextResponse.json({ success: false, error: "Provider name already exists" }, { status: 409 });
      }
      console.error("Create upstream error:", err);
      return NextResponse.json({ success: false, error: "Internal server error" }, { status: 500 });
    }
  });
});
