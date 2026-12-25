// relay plan 的依赖装配（仅中心）：把 ProxyDeps 的同一份实现接到 PlanDeps 上。
// 复用 createProxyDeps()：健康、session 粘性、命名路由/分类器、配额读口径全部同一份代码，
// 新增的只有「带 key id」的 key 解析（lease 需要 key id 做 AAD 绑定）。
//
// apiKeyOf：lease 需要 key 明文，但 plan 结果里**不放**明文（避免将来被直接回显）。
// 明文只在本次请求的闭包里驻留，不落盘、不进日志。
// device-only provider 的 key 中心无法解密：改为按 deviceId 取设备封密副本（deviceSealOf），
// 由绑定设备用自己的私钥解封。
import { createProxyDeps, loadPlainUpstreamKeysWithIds } from "@/lib/gateway/proxy-deps";
import { withSkipCache } from "@/lib/db/cache";
import type { PlanDeps } from "@/lib/gateway/plan";
import {
  getUpstreamDeviceOnly,
  loadSealedKeysForDevice,
} from "@/lib/device/upstream-bindings";

export function createPlanDeps(deviceId: number): {
  deps: PlanDeps;
  apiKeyOf: (keyId: number) => string | null;
  deviceSealOf: (keyId: number) => string | null;
} {
  const proxy = createProxyDeps();
  const apiKeys = new Map<number, string>();
  const deviceSeals = new Map<number, string>();
  const deps: PlanDeps = {
    // 只有「绑定当前 device 的 device-only provider」会出现在该上下文的候选池
    loadUpstreams: () => proxy.loadUpstreams(deviceId),
    resolveUpstreamKeys: async (upstreamId) => {
      if (await getUpstreamDeviceOnly(upstreamId)) {
        const keys = await loadSealedKeysForDevice(upstreamId, deviceId);
        for (const key of keys) deviceSeals.set(key.id, key.seal);
        return keys.map((key) => ({ id: key.id, apiKey: "", deviceKeySeal: key.seal }));
      }
      const keys = await withSkipCache(() => loadPlainUpstreamKeysWithIds(upstreamId));
      for (const key of keys) apiKeys.set(key.id, key.apiKey);
      return keys;
    },
    loadNamedRoutes: proxy.loadNamedRoutes,
    loadNamedRouteTargets: proxy.loadNamedRouteTargets,
    runClassifier: proxy.runClassifier,
    session: proxy.session,
    health: proxy.health,
    lookupResponseOwner: proxy.lookupResponseOwner,
    quota: proxy.quota,
    // 分类器自身的 token 成本照旧写 token_records（无 device_id：那是中心侧开销，不是 relay 流量）
    onClassifierUsage: proxy.onUsage,
    log: proxy.log,
  };
  return {
    deps,
    apiKeyOf: (keyId) => apiKeys.get(keyId) ?? null,
    deviceSealOf: (keyId) => deviceSeals.get(keyId) ?? null,
  };
}
