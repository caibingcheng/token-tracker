// relay 入口：只挂 /v1* /v1beta* /raw*（纯透传）+ /pair（内联页）。
// 不注册 /api/*（device 端点属于中心，relay 不做 sub node 互通），不引入会话验签。
//
// 构建期硬约束：本入口的 bundle 里不存在 @/lib/db / @/lib/auth / @/lib/gateway/proxy
//（见 scripts/build-server.mjs 的第二个 build()）。启动自检只是防「拉错镜像」，
// 真正的边界是 bundle 里没有那些代码。
import { serve } from "@hono/node-server";
import type { Context } from "hono";
import { Hono } from "hono";
import { prepare, rebaseSessionFingerprint, RelayHttpError } from "./prepare";
import { requestPlan, type PlanRequest } from "./plan-client";
import { executePlan } from "./executor";
import {
  currentDeviceToken,
  devicePrivateKeyPem,
  pairPageAllowed,
  pairRuntime,
  pairView,
  recordPlanOutcome,
  recoverFromRejectedToken,
  renderPairPage,
  startPairing,
} from "./pair";
import { centerUrlHash, getCenterDeviceName, setCenterDeviceName } from "./state";
import {
  configuredVkFingerprint,
  setConfiguredVkToken,
  vkHostAllowed,
} from "./vk-config";
import { RELAY_BUILD, RELAY_VERSION } from "./version";
import { privateUpstreamsAllowed } from "@/lib/gateway/url-guard";
import { stripRawPassthroughPrefix } from "@/lib/gateway/url-utils";

const CENTER_ONLY_ENV = ["SQLITE_DATABASE_PATH", "ADMIN_API_KEY", "LOCAL_ADMIN_BYPASS", "GATEWAY_SECRET"];
const MODEL_LIST_HEADERS = { "cache-control": "no-store", "x-accel-buffering": "no" };

// ---- CLI 参数（个人设备直接 node relay.js / CLI 包装运行）----
// 只支持长选项，映射到同名 env；env 仍可用（Docker/hosting 场景不变），显式 flag 覆盖 env。
const CLI_USAGE = `token-tracker relay

Usage: relay [--center <url>] [--host <addr>] [--port <n>] [--state <path>]
             [--name <device-name>] [--allow-private-upstreams] [--pair-page <local|off|on>]
             [--allow-vk-non-loopback]

Env equivalents: CENTER_URL / HOSTNAME / PORT / RELAY_STATE_PATH / RELAY_DEVICE_NAME /
ALLOW_PRIVATE_UPSTREAMS / RELAY_PAIR_PAGE / RELAY_ALLOW_VK_NON_LOOPBACK.
Flags win over env; both win over defaults.
Defaults: host 127.0.0.1, port 3000, state <legacy ./data/> ? legacy : user config dir.`;

function readCliArgsIntoEnv(argv: string[]): void {
  const envByFlag: Record<string, string> = {
    "--center": "CENTER_URL",
    "--host": "HOSTNAME",
    "--port": "PORT",
    "--state": "RELAY_STATE_PATH",
    "--name": "RELAY_DEVICE_NAME",
    "--pair-page": "RELAY_PAIR_PAGE",
    "--allow-private-upstreams": "ALLOW_PRIVATE_UPSTREAMS",
    "--allow-vk-non-loopback": "RELAY_ALLOW_VK_NON_LOOPBACK",
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === "--help" || raw === "-h") {
      console.log(CLI_USAGE);
      process.exit(0);
    }
    // --flag=value 与 --flag value 两种形状
    const eq = raw.indexOf("=");
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const envName = envByFlag[flag];
    if (!envName) {
      console.error(`[relay] unknown argument: ${raw}`);
      console.error(CLI_USAGE);
      process.exit(1);
    }
    const value = eq > 0 ? raw.slice(eq + 1) : argv[++i];
    if (value === undefined || value === "") {
      console.error(`[relay] ${flag} expects a value`);
      process.exit(1);
    }
    process.env[envName] = value;
  }
}

readCliArgsIntoEnv(process.argv.slice(2));

function errorResponse(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// 防误拉错镜像：relay 进程里出现中心专用 env 直接拒绝启动（不是安全边界）
function assertRelayEnv(): void {
  const leaked = CENTER_ONLY_ENV.filter((name) => {
    const value = process.env[name];
    return value !== undefined && value !== "";
  });
  if (leaked.length > 0) {
    console.error(
      `[relay] refusing to start: this image is for the center (found ${leaked.join(", ")}). ` +
        "Use the token-tracker-relay image instead."
    );
    process.exit(1);
  }
  const centerUrl = process.env.CENTER_URL?.trim();
  if (!centerUrl) {
    console.error("[relay] refusing to start: CENTER_URL is required");
    process.exit(1);
  }
  let parsed: URL;
  try {
    parsed = new URL(centerUrl);
  } catch {
    console.error("[relay] refusing to start: CENTER_URL is not a valid URL");
    process.exit(1);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    console.error("[relay] refusing to start: CENTER_URL must start with http(s)://");
    process.exit(1);
  }
  const loopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "::1" ||
    parsed.hostname.startsWith("127.");
  // 明文 http 只在环回/内网部署下允许（device token 与 lease 都走这条链路）
  if (parsed.protocol === "http:" && !loopback && !privateUpstreamsAllowed()) {
    console.error(
      "[relay] refusing to start: CENTER_URL must use https for non-loopback hosts " +
        "(set ALLOW_PRIVATE_UPSTREAMS=true only for trusted private networks)"
    );
    process.exit(1);
  }
}

assertRelayEnv();

const port = Number(process.env.PORT || 3000);
// CLI 个人设备默认只听回环；Docker 镜像显式 ENV HOSTNAME=0.0.0.0（Dockerfile），不受影响
const hostname = process.env.HOSTNAME || "127.0.0.1";

// 桌面外壳（Electron fork）经 IPC 注入配置：vk 不走 env / 命令行（ps 与 /proc/PID/environ 可见）。
// fail-closed：收到 vk 时若监听在非回环地址且没显式开开关，直接丢掉并报错。
function applyInjectedConfig(msg: unknown): void {
  if (msg === null || typeof msg !== "object") return;
  const m = msg as { type?: unknown; vk?: unknown };
  if (m.type !== "relay-config") return;
  if (typeof m.vk !== "string") return;
  setConfiguredVkToken(m.vk);
  if (!vkHostAllowed(hostname)) {
    setConfiguredVkToken(null);
    console.error(
      `[relay] refusing injected virtual key: listening on ${hostname} requires RELAY_ALLOW_VK_NON_LOOPBACK=true`
    );
    return;
  }
  const fp = configuredVkFingerprint();
  console.log(`[relay] virtual key ${fp ? `configured (${fp.slice(0, 8)}…)` : "cleared"} from desktop host`);
}
if (process.send) process.on("message", applyInjectedConfig);

// /pair 页的访问控制要拿对端地址（默认只允许环回/私网来源）
function remoteAddress(c: Context): string | null {
  return (
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
      ?.remoteAddress ?? null
  );
}

const app = new Hono({ strict: false });

// /pair 页的安全响应头：relay 是独立 Hono 实例，不走中心 src/server/security-headers.ts。
// 页面含内联 <script>（自动刷新）与内联 <style>（卡片样式），两者都需要 'unsafe-inline' ——
// 少了 style-src 时 style-src 回落到 default-src 'self'，内联样式被拒，页面退化成裸文字。
// frame-ancestors 'none' + XFO 防 clickjacking（默认只放行环回/私网来源，但同一内网的
// 其他网页仍可把它包成 iframe 骗管理员输码）。
const PAIR_PAGE_HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'",
};

// /pair 页的标签页图标：relay 镜像只带 build/relay.js，没有静态资源目录，所以图标内联成
// SVG 常量（与中心 src/app/icon.svg 同一套柱状图）。/pair 页 CSP 的 default-src 'self'
// 覆盖 img-src，同源 /icon.svg 可加载。
const RELAY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="bg" x1="0" y1="0" x2="512" y2="512"><stop offset="0%" stop-color="#6366f1"/><stop offset="100%" stop-color="#3b82f6"/></linearGradient></defs><rect width="512" height="512" rx="128" fill="url(#bg)"/><rect x="140" y="260" width="64" height="132" rx="16" fill="white" opacity="0.9"/><rect x="224" y="180" width="64" height="212" rx="16" fill="white" opacity="0.9"/><rect x="308" y="120" width="64" height="272" rx="16" fill="white" opacity="0.9"/></svg>`;
const ICON_HEADERS = {
  "content-type": "image/svg+xml",
  "x-content-type-options": "nosniff",
  "cache-control": "public, max-age=86400",
};

function serveRelayIcon(): Response {
  return new Response(RELAY_ICON_SVG, { headers: ICON_HEADERS });
}

app.get("/icon.svg", serveRelayIcon);
// /favicon.ico 也回同一份 SVG：没读 <link> 的客户端（或旧缓存）会按约定路径来要，
// 给 404 只会在浏览器控制台和访问日志里刷噪音。
app.get("/favicon.ico", serveRelayIcon);

app.get("/pair", (c) => {
  if (!pairPageAllowed(remoteAddress(c))) {
    return new Response(
      "pair page is local-only (set RELAY_PAIR_PAGE=on to expose it); the code is printed in `docker logs`\n",
      {
        status: 403,
        headers: { ...PAIR_PAGE_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      }
    );
  }
  return new Response(renderPairPage(), {
    headers: { ...PAIR_PAGE_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
});

// /pair 页的自动刷新数据源：同一份 pairView()，页面只在派生值变化时整页重渲染
app.get("/pair/status", (c) => {
  if (!pairPageAllowed(remoteAddress(c))) {
    return c.json({ error: "pair page is local-only" }, 403, { ...PAIR_PAGE_HEADERS, "cache-control": "no-store" });
  }
  return c.json(pairView(), 200, { ...PAIR_PAGE_HEADERS, "cache-control": "no-store" });
});

let policyChecked = false;
let revokedLogged = false;

// 请求级关联 id：日志里唯一能把「客户端报错」串到「某次 plan / 某条 hop」的东西。
// 进程内递增即可（跨重启不要求唯一，docker logs 自带时间戳）。
let requestSeq = 0;
function nextRequestId(): string {
  return (++requestSeq).toString(36);
}

// plan 慢到这个程度已经在客户端感知为卡顿，而它不产生任何 hop 日志（还没走到转发）
const SLOW_PLAN_WARN_MS = 2_000;

async function handleProxy(c: Context): Promise<Response> {
  // 客户端请求到达时刻：e2e 延迟样本的起点（含客户端上传 body 与 plan 往返）
  const receivedAt = Date.now();
  const rid = nextRequestId();
  const deviceToken = currentDeviceToken();
  if (!deviceToken) {
    return errorResponse(503, "relay_not_paired", "Relay is not paired with the center yet");
  }
  const url = new URL(c.req.url);
  const method = c.req.method.toUpperCase();
  // method 白名单与直连 proxy.ts 同口径：GET /…/models 与 /v1/responses/{id} 系列（retrieve /
  // cancel / delete …）例外，其余只收 POST/PUT/PATCH。不拦会把客户端误用拖成 plan 400
  // “Unable to determine model”，与直连的 405 对不上。
  const isModelsGet = method === "GET" && url.pathname.endsWith("/models");
  const isResponsesSub = url.pathname.startsWith("/v1/responses/");
  if (!["POST", "PUT", "PATCH"].includes(method) && !isModelsGet && !isResponsesSub) {
    return errorResponse(405, "method_not_allowed", "Method not allowed");
  }
  let prepared;
  try {
    prepared = await prepare(c.req.raw, url);
  } catch (err) {
    if (err instanceof RelayHttpError) return errorResponse(err.status, err.type, err.message);
    throw err;
  }
  const configuredFp = configuredVkFingerprint();
  let vkFp = prepared.vkFp;
  let sessionFingerprint = prepared.sessionFingerprint;
  // 客户端没带 key → 用 relay 配置的 vk 兜底（会话指纹同步按配置 vk 重算）
  if (vkFp === null && configuredFp !== null) {
    vkFp = configuredFp;
    sessionFingerprint = rebaseSessionFingerprint(prepared, vkFp);
  }
  if (!vkFp) {
    return errorResponse(401, "authentication_error", "Missing virtual key");
  }

  // responses 子资源的 response id 要在剥掉 /raw 前缀后的内层 path 上取（与直连同口径）
  const pathname = stripRawPassthroughPrefix(url.pathname) ?? url.pathname;
  const responseId = pathname.startsWith("/v1/responses/")
    ? pathname.slice("/v1/responses/".length).split("/")[0] || null
    : null;
  const planRequest: PlanRequest = {
    vkFp,
    path: prepared.path,
    model: prepared.model,
    protocol: prepared.protocol,
    stream: prepared.stream,
    nativeSessionId: prepared.nativeSessionId,
    sessionFingerprint,
    hasMessages: prepared.hasMessages,
    responseId,
    userAgent: c.req.header("user-agent")?.slice(0, 512) ?? null,
    estimatedInputTokens: prepared.estimatedInputTokens,
    headerNames: prepared.headerNames,
  };

  let planned;
  const planStartedAt = Date.now();
  try {
    planned = await requestPlan(deviceToken, planRequest);
    // 配置 vk 兜底：客户端自带的 key 被中心判为未知（dummy key / 已被删的 vk）→ 换配置 vk 重试一次
    if (
      !planned.ok &&
      planned.status === 401 &&
      planned.error.error.type === "invalid_api_key" &&
      configuredFp !== null &&
      planRequest.vkFp !== configuredFp
    ) {
      planRequest.vkFp = configuredFp;
      planRequest.sessionFingerprint = rebaseSessionFingerprint(prepared, configuredFp);
      planned = await requestPlan(deviceToken, planRequest);
    }
  } catch (err) {
    console.error(
      `[relay] rid=${rid} plan request failed after ${Date.now() - planStartedAt}ms: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    recordPlanOutcome("center unreachable");
    return errorResponse(502, "center_unreachable", "Center is unreachable from this relay");
  }
  const planMs = Date.now() - planStartedAt;
  if (planMs >= SLOW_PLAN_WARN_MS) {
    // 覆盖「客户端先卡住、hop 日志却安静」的空档：慢在中心侧，还没走到转发
    console.warn(
      `[relay] rid=${rid} slow plan: ${planMs}ms status=${planned.ok ? 200 : planned.status} (model ${
        planRequest.model ?? "-"
      }, stream ${planRequest.stream === true ? "yes" : "no"})`
    );
  }
  if (!planned.ok) {
    if (planned.deviceRevoked) {
      // 被 admin 撤销 ≠ token 无效：保留 token，中心 unrevoke 后下一次请求就自动恢复。
      // （以前一律清 token + 重新配对，导致 unrevoke 后 relay 已把凭证丢掉，永远连不上）
      if (!revokedLogged) {
        revokedLogged = true;
        console.warn(
          "[relay] this device is revoked on the center — keeping the token; unrevoke it under Admin → Devices to recover"
        );
      }
      recordPlanOutcome("revoked");
      return errorResponse(
        503,
        "relay_revoked",
        "This relay device was revoked on the center; unrevoke it in Admin → Devices"
      );
    }
    recordPlanOutcome(`${planned.status} ${planned.error.error.type}`);
    if (planned.deviceTokenRejected) {
      // 自愈：清楚旧 token 并重新配对（同一 fingerprint 会被中心当作 reauth，历史记录不断链）
      void recoverFromRejectedToken(planned.error.error.message);
      return errorResponse(
        503,
        "relay_unpaired",
        "This relay is no longer authorized by the center; it is pairing again — check /pair on the relay"
      );
    }
    if (planned.status === 401) {
      // 走到这里只可能是业务 401（vk 拒绝）：device token 被拒已在上面两个分支提前返回
      console.error(
        `[relay] rid=${rid} plan 401 ${planned.error.error.type}: ${planned.error.error.message}`
      );
    }
    return errorResponse(planned.status, planned.error.error.type, planned.error.error.message);
  }

  const plan = planned.plan;
  // 恢复后重置：下次再被撤销时还能打一行提示
  revokedLogged = false;
  // 中心改名（PATCH /admin/devices/:id）后无需心跳：下一次 plan 就带回来，/pair 页跟着变。
  // 只在变化时打一行日志，避免每个请求都刷屏。
  if (plan.device && plan.device.name !== null && plan.device.name !== getCenterDeviceName()) {
    console.log(`[relay] center device name: "${plan.device.name}"`);
    setCenterDeviceName(plan.device.name);
  }
  if (!policyChecked) {
    policyChecked = true;
    const localMb = Math.max(1, Math.round(Number(process.env.GATEWAY_MAX_BODY_MB ?? 32)));
    const centerMb = plan.policy?.centerMaxBodyMb;
    if (typeof centerMb !== "number" || !Number.isFinite(centerMb)) {
      // 旧中心不下发：跳过对比（弱匹配）
    } else if (localMb < centerMb) {
      console.warn(
        `[relay] warn: local maxBodyMb=${localMb} < center=${centerMb}; some requests accepted by the center will be rejected here`
      );
    } else if (localMb > centerMb) {
      console.log(
        `[relay] info: local maxBodyMb=${localMb} > center=${centerMb}; bodies ${centerMb}-${localMb}MB are accepted only via this relay`
      );
    }
  }

  // models 模式：快照来自中心（非通配 enabled_models ∪ enabled 命名路由名，已按 vk allowlist 过滤）
  // != null 同时容缺（旧中心不下发 → 非 models 模式照常执行）
  if (plan.modelsSnapshot != null) {
    const models = plan.modelsSnapshot;
    recordPlanOutcome("ok (models)");
    return new Response(
      JSON.stringify({
        object: "list",
        data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "gateway" })),
      }),
      { headers: { ...MODEL_LIST_HEADERS, "content-type": "application/json" } }
    );
  }

  return executePlan({
    plan,
    deviceToken,
    devicePrivateKeyPem: devicePrivateKeyPem(),
    prepared,
    request: c.req.raw,
    requestId: rid,
    receivedAt,
    streamIdleTimeoutMs: (plan.policy?.streamIdleTimeoutMinutes ?? 30) * 60_000,
    onOutcome: recordPlanOutcome,
  });
}

app.all("/v1/*", handleProxy);
app.all("/v1beta/*", handleProxy);
app.all("/raw/*", handleProxy);

app.notFound((c) =>
  c.req.path === "/"
    ? c.text(`token-tracker relay ${RELAY_VERSION} (build ${RELAY_BUILD})\n`, 200)
    : errorResponse(404, "not_found", "Not found")
);

const rt = pairRuntime();
if (
  rt.state.centerUrlHash &&
  rt.state.centerUrlHash !== centerUrlHash(process.env.CENTER_URL ?? "")
) {
  console.warn(
    "[relay] CENTER_URL changed since pairing — re-pair this relay if plan requests fail"
  );
}
if (rt.state.deviceToken) {
  console.log(`[relay] paired${rt.state.pairedAt ? ` at ${rt.state.pairedAt}` : ""}; waiting for requests`);
} else {
  void startPairing();
}
const server = serve({ fetch: app.fetch, port, hostname }, (info) => {
  console.log(`[relay] listening on http://${hostname}:${info.port} (protocol ${RELAY_VERSION}, build ${RELAY_BUILD})`);
});

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// 桌面外壳（Windows）停止 relay 时发这个：那边 proc.kill() 是硬杀，先让 relay 自己关服务器
if (process.send) {
  process.on("message", (msg: unknown) => {
    if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "relay-shutdown") shutdown();
  });
}
