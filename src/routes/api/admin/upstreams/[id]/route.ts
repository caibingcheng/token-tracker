import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db, initDatabase, upstreamsTable, upstreamKeysTable, upstreamModelHealthTable } from "@/lib/db";
import { withSkipCache } from "@/lib/db/cache";
import { withAuth } from "@/lib/auth/guard";
import {
  deriveProviderId,
  isProtocol,
  isValidProviderId,
  parseEnabledModels,
} from "@/lib/gateway/model-router";
import { isBalanceFetchMode, balanceAutoFetchOf, normalizeBalanceFetchMode } from "@/lib/gateway/balance";
import {
  validateUpstreamBaseUrl,
  validateProxyUrl,
  InvalidUpstreamUrlError,
  sanitizeProxyUrlForDisplay,
} from "@/lib/gateway/url-guard";
import { encryptSecret, decryptSecret, GatewaySecretMissingError } from "@/lib/gateway/crypto";
import {
  isValidHeaderTransforms,
  normalizeHeaderTransforms,
  parseHeaderTransforms,
} from "@/lib/gateway/header-transforms";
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
import { decryptProxyUrl, healthTracker } from "@/lib/gateway/proxy-deps";
import { recordAuditLog, extractClientInfo } from "@/lib/admin/audit";
import { isReservedRemoteName, REMOTE_NAME_PREFIX } from "@/lib/ingest/validate";
import {
  convertUpstreamToDeviceOnly,
  deleteUpstreamDeviceOnlyRows,
  getBoundDevices,
  isDeviceOnlyUnrecoverable,
  removeDeviceBindings,
  replaceDeviceOnlyKeys,
  resolveBindableDevices,
  setBindings,
  type BindableDevice,
} from "@/lib/device/upstream-bindings";

interface Params {
  params: Promise<{ id: string }>;
}

async function findUpstream(id: number) {
  const rows = await db.select().from(upstreamsTable).where(eq(upstreamsTable.id, id));
  return rows[0] || null;
}

async function withKeys(upstream: any) {
  const keyRows = await db
    .select()
    .from(upstreamKeysTable)
    .where(eq(upstreamKeysTable.upstreamId, upstream.id));
  const proxyUrl = decryptProxyUrl(upstream.proxyUrlEncrypted);
  const {
    proxyUrlEncrypted: _proxyUrlEncrypted,
    headerTransforms: _raw,
    probeConfig: _probe,
    modelProbeConfigs: _mpc,
    ...rest
  } = upstream;
  return {
    ...rest,
    enabled: upstream.enabled === 1,
    enabledModels: parseEnabledModels(upstream.enabledModels),
    balance: upstream.balance ?? null,
    balanceUpdatedAt: upstream.balanceUpdatedAt ?? null,
    balanceFetchMode: upstream.balanceFetchMode,
    balanceAutoFetch: balanceAutoFetchOf(
      normalizeBalanceFetchMode(upstream.balanceFetchMode),
      upstream.baseUrl,
      upstream.name
    ),
    hasProxy: proxyUrl !== null,
    proxyDisplay: proxyUrl ? sanitizeProxyUrlForDisplay(proxyUrl) : null,
    headerTransforms: parseHeaderTransforms(upstream.headerTransforms),
    probeConfig: parseProbeConfig(upstream.probeConfig),
    modelProbeConfigs: parseModelProbeConfigs(upstream.modelProbeConfigs),
    classifierModels: parseClassifierModels(upstream.classifierModels),
    providerId: upstream.providerId ?? deriveProviderId(upstream.name),
    useProviderIdPrefix: upstream.useProviderIdPrefix === 1,
    deviceOnly: upstream.deviceOnly === 1,
    boundDevices: (await getBoundDevices(upstream.id)).map((d) => ({
      id: d.id,
      name: d.name,
      fingerprint: d.fingerprint,
      revoked: d.revokedAt !== null,
    })),
    keys: keyRows.map((k: any) => ({
      id: k.id,
      enabled: k.enabled === 1,
      lastStatus: k.lastStatus,
      createdAt: k.createdAt,
    })),
  };
}

export const GET = withAuth(async (request: NextRequest, ctx: any) => {
  const { params } = ctx as Params; // params 为 Promise（Next 15+ 动态路由）
  const paramsResolved = await params;
  return withSkipCache(async () => {
    await initDatabase();
    const id = Number(paramsResolved.id);
    const upstream = await findUpstream(id);
    if (!upstream) {
      return NextResponse.json({ success: false, error: "Provider not found" }, { status: 404 });
    }
    return NextResponse.json({ success: true, data: await withKeys(upstream) });
  });
});

export const PATCH = withAuth(async (request: NextRequest, ctx: any) => {
  const { params } = ctx as Params; // params 为 Promise（Next 15+ 动态路由）
  const paramsResolved = await params;
  return withSkipCache(async () => {
    await initDatabase();
    const id = Number(paramsResolved.id);
    const upstream = await findUpstream(id);
    if (!upstream) {
      return NextResponse.json({ success: false, error: "Provider not found" }, { status: 404 });
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ success: false, error: "Invalid JSON body" }, { status: 400 });
    }

    const values: Record<string, unknown> = {};
    const currentlyDeviceOnly = upstream.deviceOnly === 1;
    let effectiveDeviceOnly = currentlyDeviceOnly;
    let bindingOrKeyChanged = false;
    let pendingConversionKeys: { keyId: number; apiKey: string; enabled: boolean }[] | null = null;
    let pendingReplaceKeys: { apiKey: string; enabled: boolean }[] | null = null;
    let pendingDeviceIds: number[] | null = null;
    let pendingDevices: BindableDevice[] | null = null;
    let pendingRemovedDeviceIds: number[] = [];

    if (body.deviceOnly !== undefined && typeof body.deviceOnly !== "boolean") {
      return NextResponse.json(
        { success: false, error: "deviceOnly must be a boolean" },
        { status: 400 }
      );
    }
    if (currentlyDeviceOnly && body.deviceOnly === false) {
      return NextResponse.json(
        {
          success: false,
          error: "Device-only providers cannot be converted back; delete and recreate the provider",
        },
        { status: 400 }
      );
    }

    const parseRequestedDeviceIds = async (
      raw: unknown,
      allowEmpty: boolean
    ): Promise<
      | { ok: true; devices: BindableDevice[]; ids: number[] }
      | { ok: false; error: string }
    > => {
      if (!Array.isArray(raw)) return { ok: false, error: "deviceIds must be an array" };
      const numeric = raw.map((v) => Number(v));
      if (numeric.some((n) => !Number.isInteger(n) || n <= 0)) {
        return { ok: false, error: "Invalid deviceIds" };
      }
      if (new Set(numeric).size !== numeric.length) {
        return { ok: false, error: "Invalid deviceIds" };
      }
      if (numeric.length === 0) {
        if (allowEmpty) return { ok: true, devices: [], ids: [] };
        return { ok: false, error: "Device-only provider requires at least one bound device" };
      }
      const resolved = await resolveBindableDevices(numeric);
      if (!resolved.ok) return resolved;
      return { ok: true, devices: resolved.devices, ids: resolved.devices.map((d) => d.id) };
    };

    const parseReenteredKeys = (raw: unknown): { apiKey: string; enabled: boolean }[] | null => {
      if (!Array.isArray(raw)) return null;
      const out: { apiKey: string; enabled: boolean }[] = [];
      for (const item of raw) {
        if (typeof item !== "string") return null;
        const apiKey = item.trim();
        if (!apiKey) return null;
        out.push({ apiKey, enabled: true });
      }
      return out;
    };

    // 普通 provider → device-only：host 解密现有 keys 并按所选绑定设备重新封密（此后 host 无法解密）
    if (!currentlyDeviceOnly && body.deviceOnly === true) {
      if (body.deviceIds === undefined) {
        return NextResponse.json(
          { success: false, error: "deviceIds is required for device-only providers" },
          { status: 400 }
        );
      }
      const parsed = await parseRequestedDeviceIds(body.deviceIds, false);
      if (!parsed.ok) {
        return NextResponse.json({ success: false, error: parsed.error }, { status: 400 });
      }
      const keyRows = await db
        .select()
        .from(upstreamKeysTable)
        .where(eq(upstreamKeysTable.upstreamId, id));
      const entries: { keyId: number; apiKey: string; enabled: boolean }[] = [];
      for (const row of keyRows as any[]) {
        let plain: string;
        try {
          plain = decryptSecret(row.apiKeyEncrypted);
        } catch (err) {
          if (err instanceof GatewaySecretMissingError) {
            return NextResponse.json(
              { success: false, error: "GATEWAY_SECRET is not configured" },
              { status: 503 }
            );
          }
          return NextResponse.json(
            {
              success: false,
              error: "Failed to decrypt existing keys for conversion; ensure GATEWAY_SECRET matches",
            },
            { status: 400 }
          );
        }
        entries.push({
          keyId: Number(row.id),
          apiKey: plain,
          enabled: row.enabled === 1,
        });
      }
      pendingConversionKeys = entries;
      pendingDeviceIds = parsed.ids;
      pendingDevices = parsed.devices;
      bindingOrKeyChanged = true;
      effectiveDeviceOnly = true;
      values.deviceOnly = 1;
    } else if (currentlyDeviceOnly) {
      // 已不可恢复（设备全清 / 有 key 无 seal）：不允许再改，只能删除重建
      if (await isDeviceOnlyUnrecoverable(id)) {
        return NextResponse.json(
          {
            success: false,
            error:
              "This device-only provider's keys are unrecoverable; delete and recreate the provider",
          },
          { status: 400 }
        );
      }
      if (body.deviceIds !== undefined) {
        const parsed = await parseRequestedDeviceIds(body.deviceIds, true);
        if (!parsed.ok) {
          return NextResponse.json({ success: false, error: parsed.error }, { status: 400 });
        }
        const current = await getBoundDevices(id);
        const currentIds = new Set(current.map((d) => d.id));
        const requestedIds = new Set(parsed.ids);
        const added = parsed.ids.filter((did) => !currentIds.has(did));
        const removed = current.map((d) => d.id).filter((did) => !requestedIds.has(did));
        const existingKeyCount = (
          await db
            .select({ id: upstreamKeysTable.id })
            .from(upstreamKeysTable)
            .where(eq(upstreamKeysTable.upstreamId, id))
        ).length;
        let nextKeys: { apiKey: string; enabled: boolean }[] | null = null;
        if (added.length > 0) {
          // host 无法把已有密文重新封给新设备：必须重新输入全部 keys（整体替换）
          if (existingKeyCount > 0 && body.keys === undefined) {
            return NextResponse.json(
              {
                success: false,
                error: "Adding a bound device requires re-entering all API keys (keys)",
              },
              { status: 400 }
            );
          }
          if (body.keys !== undefined) {
            const parsedKeys = parseReenteredKeys(body.keys);
            if (!parsedKeys) {
              return NextResponse.json({ success: false, error: "Invalid keys" }, { status: 400 });
            }
            if (parsedKeys.length === 0 && existingKeyCount > 0) {
              return NextResponse.json(
                { success: false, error: "keys cannot be empty when re-entering existing keys" },
                { status: 400 }
              );
            }
            nextKeys = parsedKeys;
          }
        } else if (body.keys !== undefined) {
          const parsedKeys = parseReenteredKeys(body.keys);
          if (!parsedKeys) {
            return NextResponse.json({ success: false, error: "Invalid keys" }, { status: 400 });
          }
          if (parsedKeys.length === 0 && existingKeyCount > 0) {
            return NextResponse.json(
              { success: false, error: "keys cannot be empty when replacing existing keys" },
              { status: 400 }
            );
          }
          nextKeys = parsedKeys;
        }
        if (parsed.ids.length > 0 && nextKeys !== null) {
          pendingReplaceKeys = nextKeys;
          pendingDevices = parsed.devices;
          pendingDeviceIds = parsed.ids;
          bindingOrKeyChanged = true;
        } else if (parsed.ids.length === 0) {
          // 解绑最后一台设备：停用待删除重建（seals/bindings 全清）
          pendingRemovedDeviceIds = Array.from(currentIds);
          pendingDeviceIds = [];
          bindingOrKeyChanged = true;
          values.enabled = 0;
        } else if (added.length > 0 || removed.length > 0) {
          pendingRemovedDeviceIds = removed;
          pendingDeviceIds = parsed.ids;
          pendingDevices = parsed.devices;
          bindingOrKeyChanged = true;
        }
      } else if (body.keys !== undefined) {
        const parsedKeys = parseReenteredKeys(body.keys);
        if (!parsedKeys || parsedKeys.length === 0) {
          return NextResponse.json({ success: false, error: "Invalid keys" }, { status: 400 });
        }
        const current = await resolveBindableDevices(
          (await getBoundDevices(id)).map((d) => d.id)
        );
        if (!current.ok) {
          return NextResponse.json({ success: false, error: current.error }, { status: 400 });
        }
        pendingReplaceKeys = parsedKeys;
        pendingDevices = current.devices;
        pendingDeviceIds = current.devices.map((d) => d.id);
        bindingOrKeyChanged = true;
      }
    } else if (body.deviceIds !== undefined) {
      return NextResponse.json(
        { success: false, error: "deviceIds requires deviceOnly" },
        { status: 400 }
      );
    }

    if (typeof body.name === "string") {
      const name = body.name.trim();
      if (!name) {
        return NextResponse.json({ success: false, error: "name cannot be empty" }, { status: 400 });
      }
      if (isReservedRemoteName(name)) {
        return NextResponse.json(
          { success: false, error: "name cannot start with \"" + REMOTE_NAME_PREFIX + "\"" },
          { status: 400 }
        );
      }
      values.name = name;
    }
    if (typeof body.protocol === "string") {
      if (!isProtocol(body.protocol)) {
        return NextResponse.json({ success: false, error: "Invalid protocol" }, { status: 400 });
      }
      values.protocol = body.protocol;
    }
    if (typeof body.baseUrl === "string") {
      const baseUrl = body.baseUrl.trim().replace(/\/+$/, "");
      try {
        await validateUpstreamBaseUrl(baseUrl);
      } catch (err) {
        if (err instanceof InvalidUpstreamUrlError) {
          return NextResponse.json({ success: false, error: err.message }, { status: 400 });
        }
        throw err;
      }
      values.baseUrl = baseUrl;
    }
    // provider id：显式字符串覆盖；空串 → 重新由 name 推导（name 变更时用新名）；省略保持现状
    if (body.providerId !== undefined && body.providerId !== null) {
      if (typeof body.providerId !== "string") {
        return NextResponse.json({ success: false, error: "Invalid providerId" }, { status: 400 });
      }
      const trimmed = body.providerId.trim();
      const nextProviderId =
        trimmed === ""
          ? deriveProviderId(
              typeof values.name === "string" ? values.name : upstream.name
            )
          : trimmed;
      if (!isValidProviderId(nextProviderId)) {
        return NextResponse.json(
          {
            success: false,
            error: "Invalid providerId: non-empty, <=64 chars, no '/' or whitespace",
          },
          { status: 400 }
        );
      }
      values.providerId = nextProviderId;
    }
    if (body.useProviderIdPrefix !== undefined) {
      if (typeof body.useProviderIdPrefix !== "boolean") {
        return NextResponse.json(
          { success: false, error: "useProviderIdPrefix must be a boolean" },
          { status: 400 }
        );
      }
      values.useProviderIdPrefix = body.useProviderIdPrefix ? 1 : 0;
    }
    if (Array.isArray(body.enabledModels)) {
      values.enabledModels = JSON.stringify(
        body.enabledModels.filter((m) => typeof m === "string")
      );
    }
    if (body.priority !== undefined && Number.isFinite(Number(body.priority))) {
      values.priority = Number(body.priority);
    }
    if (body.enabled !== undefined) {
      values.enabled = body.enabled ? 1 : 0;
    }
    if (body.healthCheckModel !== undefined) {
      if (body.healthCheckModel === null || body.healthCheckModel === "") {
        values.healthCheckModel = null;
      } else if (typeof body.healthCheckModel === "string") {
        values.healthCheckModel = body.healthCheckModel.trim() || null;
      } else {
        return NextResponse.json(
          { success: false, error: "healthCheckModel must be a string or null" },
          { status: 400 }
        );
      }
    }
    if (body.balance !== undefined) {
      if (body.balance === null || typeof body.balance === "string") {
        values.balance = body.balance;
        values.balanceUpdatedAt = new Date().toISOString();
      } else {
        return NextResponse.json(
          { success: false, error: "balance must be a string or null" },
          { status: 400 }
        );
      }
    }
    if (body.balanceFetchMode !== undefined) {
      if (isBalanceFetchMode(body.balanceFetchMode)) {
        values.balanceFetchMode = body.balanceFetchMode;
      } else {
        return NextResponse.json(
          { success: false, error: "Invalid balanceFetchMode" },
          { status: 400 }
        );
      }
    }
    if (body.proxyUrl !== undefined) {
      if (body.proxyUrl === null) {
        // 显式 null → 清除代理
        values.proxyUrlEncrypted = null;
      } else if (typeof body.proxyUrl === "string" && body.proxyUrl.trim() !== "") {
        try {
          await validateProxyUrl(body.proxyUrl);
        } catch (err) {
          if (err instanceof InvalidUpstreamUrlError) {
            return NextResponse.json({ success: false, error: err.message }, { status: 400 });
          }
          throw err;
        }
        values.proxyUrlEncrypted = encryptSecret(body.proxyUrl);
      } else if (body.proxyUrl !== "") {
        return NextResponse.json(
          { success: false, error: "proxyUrl must be a string or null" },
          { status: 400 }
        );
      }
      // 空字符串：视为省略（保持现状，不写库）
    }
    // 出站 header 变换：全量替换（随 upstream 保存整体提交）
    if (body.headerTransforms !== undefined) {
      if (!isValidHeaderTransforms(body.headerTransforms)) {
        return NextResponse.json(
          { success: false, error: "Invalid headerTransforms" },
          { status: 400 }
        );
      }
      values.headerTransforms = JSON.stringify(
        normalizeHeaderTransforms(body.headerTransforms)
      );
    }
    // 自定义探活端点：对象 = 设置，null = 清除（回落默认双风格）
    if (body.probeConfig !== undefined) {
      if (body.probeConfig === null) {
        values.probeConfig = null;
      } else if (isValidProbeConfig(body.probeConfig)) {
        values.probeConfig = serializeProbeConfig(body.probeConfig);
      } else {
        return NextResponse.json(
          { success: false, error: "Invalid probeConfig" },
          { status: 400 }
        );
      }
    }

    // per-model 探活端点：数组 = 全量替换，null = 清除
    if (body.modelProbeConfigs !== undefined) {
      if (body.modelProbeConfigs === null) {
        values.modelProbeConfigs = null;
      } else if (isValidModelProbeConfigs(body.modelProbeConfigs)) {
        values.modelProbeConfigs = serializeModelProbeConfigs(body.modelProbeConfigs);
      } else {
        return NextResponse.json(
          { success: false, error: "Invalid modelProbeConfigs" },
          { status: 400 }
        );
      }
    }

    // 分类器模型声明：数组 = 全量替换，null = 清除
    if (body.classifierModels !== undefined) {
      if (body.classifierModels === null) {
        values.classifierModels = null;
      } else if (
        Array.isArray(body.classifierModels) &&
        body.classifierModels.length <= MAX_CLASSIFIER_MODELS_PER_UPSTREAM &&
        body.classifierModels.every(isValidClassifierModelEntry)
      ) {
        values.classifierModels =
          body.classifierModels.length > 0 ? JSON.stringify(body.classifierModels) : null;
      } else {
        return NextResponse.json(
          { success: false, error: "Invalid classifierModels" },
          { status: 400 }
        );
      }
    }

    // device-only provider 不使用探活/分类器配置：任何对这些字段的提交都按禁用处理
    if (effectiveDeviceOnly) {
      if (values.probeConfig !== undefined) values.probeConfig = null;
      if (values.modelProbeConfigs !== undefined) values.modelProbeConfigs = null;
      if (values.classifierModels !== undefined) values.classifierModels = null;
      if (values.healthCheckModel !== undefined) values.healthCheckModel = null;
      if (values.balanceFetchMode !== undefined) values.balanceFetchMode = "none";
      if (pendingConversionKeys !== null) {
        // 普通 → device-only 转换：清掉旧探活/分类器/余额配置，停用 host 侧探活
        values.probeConfig = null;
        values.modelProbeConfigs = null;
        values.classifierModels = null;
        values.healthCheckModel = null;
        values.balanceFetchMode = "none";
      }
    }

    if (Object.keys(values).length === 0 && !bindingOrKeyChanged) {
      return NextResponse.json({ success: false, error: "No fields to update" }, { status: 400 });
    }

    try {
      // 普通 → device-only：upstreams 行 + 绑定 + key 封密在同一事务内完成（避免半转换）
      if (pendingConversionKeys !== null && pendingDevices && pendingDeviceIds) {
        await convertUpstreamToDeviceOnly(
          id,
          pendingConversionKeys,
          pendingDevices,
          pendingDeviceIds,
          values
        );
      } else if (currentlyDeviceOnly && bindingOrKeyChanged) {
        if (pendingReplaceKeys !== null && pendingDevices && pendingDeviceIds) {
          await replaceDeviceOnlyKeys(id, pendingReplaceKeys, pendingDevices);
          await setBindings(id, pendingDeviceIds);
        } else {
          if (pendingRemovedDeviceIds.length > 0) {
            await removeDeviceBindings(id, pendingRemovedDeviceIds);
          }
          if (pendingDeviceIds !== null) {
            await setBindings(id, pendingDeviceIds);
          }
        }
      }

      const result =
        pendingConversionKeys !== null
          ? [await findUpstream(id)]
          : Object.keys(values).length > 0
            ? await db
                .update(upstreamsTable)
                .set(values)
                .where(eq(upstreamsTable.id, id))
                .returning()
            : [await findUpstream(id)];
      const { ip, userAgent } = extractClientInfo(request);
      await recordAuditLog({
        action: "upstream_updated",
        targetType: "upstream",
        targetId: id,
        ip,
        userAgent,
        details: {
          changed: Object.keys(values),
          ...(bindingOrKeyChanged
            ? {
                deviceOnly: effectiveDeviceOnly,
                ...(pendingDeviceIds !== null ? { deviceIds: pendingDeviceIds } : {}),
                ...(pendingReplaceKeys !== null || pendingConversionKeys !== null
                  ? { keysReentered: true }
                  : {}),
              }
            : {}),
        },
      });
      // 探活生命周期联动：禁用停 timer 保留 DB 状态；重新启用且仍 unhealthy → 立即探活
      // （fire-and-forget，不阻塞 PATCH 响应，最长 N key × 15s 在后台完成）。
      // device-only provider 永不探活（host 无法解密 key），只靠真实请求 report 更新健康。
      if (effectiveDeviceOnly) {
        if (currentlyDeviceOnly && pendingDeviceIds !== null && pendingDeviceIds.length === 0) {
          healthTracker.stopProbing(id);
        } else if (pendingConversionKeys !== null) {
          healthTracker.stopProbing(id);
        }
      } else if (body.enabled === false) {
        healthTracker.stopProbing(id);
      } else if (body.enabled === true) {
        healthTracker.resumeProbing(id);
        if (!(await healthTracker.isHealthy(id))) {
          void healthTracker.probeNow(id).catch(() => {});
        }
      }
      // best-effort：enabled_models 变更后对新 model 自动填充官方价
      if (Array.isArray(body.enabledModels)) {
        const { autoFillForModels } = await import("@/lib/model-prices-service");
        autoFillForModels(
          body.enabledModels.filter((m) => typeof m === "string")
        ).catch(() => {});
      }
      return NextResponse.json({ success: true, data: await withKeys(result[0]) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) {
        return NextResponse.json({ success: false, error: "Provider name already exists" }, { status: 409 });
      }
      console.error("Update upstream error:", err);
      return NextResponse.json({ success: false, error: "Internal server error" }, { status: 500 });
    }
  });
});

export const DELETE = withAuth(async (request: NextRequest, ctx: any) => {
  const { params } = ctx as Params; // params 为 Promise（Next 15+ 动态路由）
  const paramsResolved = await params;
  return withSkipCache(async () => {
    await initDatabase();
    const id = Number(paramsResolved.id);
    const upstream = await findUpstream(id);
    if (!upstream) {
      return NextResponse.json({ success: false, error: "Provider not found" }, { status: 404 });
    }
    // device-only 绑定/封密行手动清理（不依赖 SQLite foreign_keys pragma）
    await deleteUpstreamDeviceOnlyRows(id);
    await db.delete(upstreamsTable).where(eq(upstreamsTable.id, id));
    // 探活清理：停 timer + 清内存态（含 model 标记），并清除 upstream_model_health 残留行
    healthTracker.removeUpstream(id);
    await db.delete(upstreamModelHealthTable).where(eq(upstreamModelHealthTable.upstreamId, id));
    const { ip, userAgent } = extractClientInfo(request);
    await recordAuditLog({
      action: "upstream_deleted",
      targetType: "upstream",
      targetId: id,
      ip,
      userAgent,
      details: { name: upstream.name },
    });
    return NextResponse.json({ success: true });
  });
});
