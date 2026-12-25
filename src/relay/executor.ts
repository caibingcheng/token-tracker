// relay 执行器：哑循环（§10.1）。
// 所有策略都来自中心下发的 plan —— relay 不判断路由、不做健康决策、不写库。
// 循环唯一的 if 就是「这个状态码在 continueOn 里吗」「要不要保留这个失败响应」。
import type { Protocol } from "@/lib/gateway/model-router";
import { isLeaseExpired, openDeviceKey, openLease, type LeasePayload } from "@/lib/gateway/lease";
import { getOutboundDispatcher } from "@/lib/gateway/proxy-dispatcher";
import { outboundFetch } from "@/lib/gateway/outbound-fetch";
import { assertOutboundUrlAllowed, privateUpstreamsAllowed } from "@/lib/gateway/url-guard";
import { stripRawPassthroughPrefix } from "@/lib/gateway/url-utils";
import { buildUpstreamHeaders } from "@/lib/gateway/upstream-headers";
import {
  createSseModelRewriter,
  rewriteModelNonStreamingBytes,
} from "@/lib/gateway/response-rewriter";
import { StreamUsageExtractor } from "@/lib/gateway/parsers/stream-usage";
import { estimateOutputTokens } from "@/lib/gateway/estimate";
import {
  parseAnthropicNonStreaming,
  parseGeminiNonStreaming,
  parseOpenAiNonStreaming,
} from "@/lib/gateway/parsers";
import type { ParsedUsage } from "@/lib/gateway/parsers/types";
import { scanTopLevelObject } from "@/lib/gateway/json-scan";
import { ensureIncludeUsage, rewriteBodyModel, type PreparedRequest } from "./prepare";
import { recordRtt } from "./latency";
import { sendReport, type PlanHopWire, type PlanWire, type ReportPayload } from "./plan-client";

const MAX_NON_STREAMING_RESPONSE_BYTES = 50 * 1024 * 1024;
const MAX_RETAINED_ERROR_BYTES = 256 * 1024;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export interface ExecuteOptions {
  plan: PlanWire;
  deviceToken: string;
  devicePrivateKeyPem: string;
  prepared: PreparedRequest;
  request: Request;
  /** 流式空闲超时（来自 plan.policy，缺省 30min） */
  streamIdleTimeoutMs?: number;
  /** 请求级关联 id（日志用；缺省 "local"） */
  requestId?: string;
  /** 客户端请求到达 relay 的时刻（e2e 样本起点；缺省则不计 e2e） */
  receivedAt?: number;
  /** /pair 页展示「最近一次 plan 结果」用 */
  onOutcome?: (label: string) => void;
}

type Failure = ReportPayload["failures"][number];
type ReportStatus = ReportPayload["status"];
type FinishFn = (
  status: ReportStatus,
  winner: ReportPayload["winner"],
  usage: ReportPayload["usage"],
  extra?: { responseId?: string | null; ttftMs?: number | null; label?: string }
) => void;

// 弱匹配兜底：中心少发字段的 hop 按标准路由语义默认（同 plan.ts 的 ROUTER_CONTINUE_ON /
// SKIP_SIBLINGS_ON；retries 是每 key 总尝试次数，标同 plan.ts 的 MAX_RETRY=2），
// passthrough 缺省不透传。保证「只要满足基础功能就能用」。
const DEFAULT_CONTINUE_ON = ["401", "403", "404", "429", "5xx", "network", "timeout"];
const DEFAULT_SKIP_SIBLINGS_ON = ["403", "404"];
const DEFAULT_RETRIES = 2;

// 卡顿探针：请求超过阈值仍未收尾时，每 60s 打一行带 stage 的日志。
// 它不改任何行为（只观测）。存在的理由：「无限期不结束」的路径——上游只发 SSE 心跳不发内容
// （bodyTimeout 与 pump 的空闲计时器都按「两次 read 之间」计时）、客户端放弃后 abort 没传播
// 到 relay 的幽灵请求——在日志里必须现形，否则事后无从判断。正常请求一行都不会打。
const STALL_WARN_INTERVAL_MS = 60_000;
const STALL_WARN_MAX_LINES = 20;

// undici 抛的超时错误名：这些都属于「连上了但没按时给出东西」，不是网络不可达。
// 以前只认 "TimeoutError"，于是 HeadersTimeoutError（首字节 300s 超时）被记成 network，
// 又因为 plan 的 continueOn 含 network → 同一个 key 再等一轮，卡顿时长翻倍。
const TIMEOUT_ERROR_NAMES = new Set(["TimeoutError", "HeadersTimeoutError", "BodyTimeoutError"]);

function classifyFailureCause(err: unknown): "timeout" | "network" {
  const name = (err as { name?: string } | null)?.name;
  return name && TIMEOUT_ERROR_NAMES.has(name) ? "timeout" : "network";
}

// 在飞请求登记表：rid → 开始时间。只用于日志（数量 + 最老一条的年龄）。
// finish 里删；executePlan 包了一层 wrapper，抛错路径也会删，不会留幽灵条目。
const inFlight = new Map<string, number>();

function inFlightLine(now = Date.now()): string {
  if (inFlight.size === 0) return "in flight 0";
  let oldest = now;
  for (const startedAt of inFlight.values()) if (startedAt < oldest) oldest = startedAt;
  return `in flight ${inFlight.size}, oldest ${Math.round((now - oldest) / 1000)}s`;
}

// hop 尝试结果一行日志（不含 URL / key / body）：卡顿时这是唯一的现场证据。
function logHopAttempt(
  rid: string,
  hop: PlanHopWire,
  attempt: number,
  elapsedMs: number,
  detail: string
): void {
  console.warn(
    `[relay] rid=${rid} hop ${hop.hopIndex} up${hop.upstreamId} #${attempt + 1}/${hop.retries}: ${detail} (${elapsedMs}ms)`
  );
}

type NormalizedHop = PlanHopWire & {
  retries: number;
  continueOn: string[];
  stopOn: string[];
  passthrough: "last-4xx" | "last-business" | null;
  timeoutMs: number | null;
  suppressHealth: string[];
  skipSiblingsOn: string[];
};

function normalizeHop(hop: PlanHopWire): NormalizedHop {
  return {
    ...hop,
    retries: Math.max(1, Math.floor(Number.isFinite(hop.retries) ? (hop.retries as number) : DEFAULT_RETRIES)),
    continueOn: Array.isArray(hop.continueOn) ? hop.continueOn : [...DEFAULT_CONTINUE_ON],
    stopOn: Array.isArray(hop.stopOn) ? hop.stopOn : [],
    passthrough: hop.passthrough ?? null,
    timeoutMs: hop.timeoutMs ?? null,
    suppressHealth: Array.isArray(hop.suppressHealth) ? hop.suppressHealth : [],
    skipSiblingsOn: Array.isArray(hop.skipSiblingsOn) ? hop.skipSiblingsOn : [...DEFAULT_SKIP_SIBLINGS_ON],
  };
}

// 取 hop 的 lease：
// - 普通 hop：解开中心 per-plan 的 X25519 lease（AAD 绑定 planId|upstreamId|keyId）
// - device-only hop：用设备私钥解封中心下发的 deviceKeySeal（AAD 绑定 upstreamId|keyId），
//   再用 hop 元数据拼出等价 LeasePayload（中心无法解密该 provider 的 key）
function resolveHopLease(
  hop: NormalizedHop,
  plan: PlanWire,
  devicePrivateKeyPem: string
): LeasePayload | null {
  if (hop.deviceKeySeal) {
    if (!hop.url || !hop.protocol) return null;
    const apiKey = openDeviceKey(hop.deviceKeySeal, devicePrivateKeyPem, {
      upstreamId: hop.upstreamId,
      keyId: hop.keyId,
    });
    if (apiKey === null) return null;
    return {
      v: 1,
      planId: plan.planId,
      upstreamId: hop.upstreamId,
      keyId: hop.keyId,
      apiKey,
      protocol: hop.protocol as Protocol,
      url: hop.url,
      proxyUrl: hop.proxyUrl ?? null,
      headers: hop.headers ?? {},
      requiresPrivateNetwork: hop.requiresPrivateNetwork === true,
      expiresAt: hop.leaseExpiresAt,
    };
  }
  if (!hop.keyLease) return null;
  return openLease(hop.keyLease, devicePrivateKeyPem, {
    planId: plan.planId,
    upstreamId: hop.upstreamId,
    keyId: hop.keyId,
  });
}

function matchesCondition(
  conditions: string[],
  status: number,
  cause?: "network" | "timeout"
): boolean {
  for (const condition of conditions) {
    if (condition === "5xx") {
      if (status >= 500 && status < 600) return true;
      continue;
    }
    if (condition === "network") {
      if (cause === "network") return true;
      continue;
    }
    if (condition === "timeout") {
      if (cause === "timeout") return true;
      continue;
    }
    if (Number(condition) === status) return true;
  }
  return false;
}

function is2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

function is3xx(status: number): boolean {
  return status >= 300 && status < 400;
}

function bodyKindOf(headers: Headers): "json" | "html" | "other" {
  const contentType = (headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("json")) return "json";
  if (contentType.includes("html")) return "html";
  return "other";
}

function errorResponse(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function copyHeader(from: Headers, to: Headers, name: string): void {
  const value = from.get(name);
  if (value) to.set(name, value);
}

function usageFromBytes(bytes: Uint8Array, protocol: Protocol): ParsedUsage | null {
  const key = protocol === "gemini" ? "usageMetadata" : "usage";
  const scan = scanTopLevelObject(bytes, [key]);
  if (!scan.valid || !scan.isObject) return null;
  const span = scan.fields.get(key);
  if (!span) return null;
  try {
    const usageJson: unknown = JSON.parse(
      new TextDecoder().decode(bytes.subarray(span.start, span.end))
    );
    switch (protocol) {
      case "anthropic":
        return parseAnthropicNonStreaming({ usage: usageJson });
      case "gemini":
        return parseGeminiNonStreaming({ usageMetadata: usageJson });
      default:
        return parseOpenAiNonStreaming({ usage: usageJson });
    }
  } catch {
    return null;
  }
}

function responseIdFromBytes(bytes: Uint8Array): string | null {
  const scan = scanTopLevelObject(bytes, ["id"]);
  if (!scan.valid || !scan.isObject) return null;
  const span = scan.fields.get("id");
  if (!span) return null;
  try {
    const id: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(span.start, span.end)));
    return typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

function toUsage(parsed: ParsedUsage | null): ReportPayload["usage"] {
  if (!parsed) {
    return { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, hasUsage: false };
  }
  return {
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    cacheRead: parsed.cacheRead,
    cacheWrite: parsed.cacheWrite,
    hasUsage: true,
  };
}

// 估算兑底（与直连 proxy.ts 同口径）：上游（尤其第三方中转）不发 usage 时按请求
// messages 估 input、按响应文本/流内累计字符估 output，记 estimated 让中心写 status='estimated'。
// 合计为 0 时仍返回 null（中心写 no_usage）。
function toEstimatedUsage(
  inputTokens: number,
  outputTokens: number
): ReportPayload["usage"] {
  if (inputTokens + outputTokens <= 0) return null;
  return { inputTokens, outputTokens, cacheRead: 0, cacheWrite: 0, hasUsage: false, estimated: true };
}

// 中断（client_aborted / stream_interrupted）的 usage：不估算（output 可能缺尾部），
// 但已解析到的值照用；一条都没解析到则上报零 token（中心据此写一条带中断 status 的记录，
// 与直连 toRecordUsage(parsed, meta, interruptStatus) 同口径）。
function toInterruptUsage(parsed: ParsedUsage | null): ReportPayload["usage"] {
  if (parsed) return toUsage(parsed);
  return { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, hasUsage: false };
}

// 成功路径的 usage 归一：上游给了真值就不估算（估算要整包 decode，不能无谓跑）
function resolveSuccessUsage(
  parsed: ParsedUsage | null,
  estimate: () => number,
  estimatedInputTokens: number
): ReportPayload["usage"] {
  return parsed ? toUsage(parsed) : toEstimatedUsage(estimatedInputTokens, estimate());
}

// 保留的失败响应：最多读 256KB（§10.1.1），其余取消，避免把大错误体全拉进内存
async function bufferRetained(resp: Response): Promise<{ bytes: Uint8Array; headers: Headers; status: number }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (resp.body) {
    const reader = resp.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > MAX_RETAINED_ERROR_BYTES) {
          const keep = value.subarray(0, Math.max(0, value.length - (total - MAX_RETAINED_ERROR_BYTES)));
          if (keep.length > 0) chunks.push(keep);
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
    }
  }
  const merged = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes: merged, headers: resp.headers, status: resp.status };
}

/** 仅测试用：清空在飞登记表（模块级，避免用例之间互相影响） */
export function resetInFlightForTest(): void {
  inFlight.clear();
}

export async function executePlan(opts: ExecuteOptions): Promise<Response> {
  const rid = opts.requestId ?? "local";
  inFlight.set(rid, Date.now());
  try {
    return await runPlan(opts, rid);
  } catch (err) {
    // 抛错路径（如非法 status 去构造 Response）也要销账，否则 in-flight 会虚高
    inFlight.delete(rid);
    throw err;
  }
}

async function runPlan(opts: ExecuteOptions, rid: string): Promise<Response> {
  const { plan, prepared: rawPrepared, request } = opts;
  // body 改写指令由中心下发（plan.injectIncludeUsage）；旧中心不下发时按本地同一条规则
  // 兜底（弱匹配），否则新 relay + 旧中心会退回大量 no_usage。 /raw 先剥前缀，
  // 与中心 resolveBodyDirectives 的判定同口径。
  const innerPath = stripRawPassthroughPrefix(rawPrepared.path.split("?")[0] ?? "");
  const injectIncludeUsage =
    plan.injectIncludeUsage ??
    (innerPath === "/v1/chat/completions" && rawPrepared.stream === true);
  const prepared = injectIncludeUsage ? ensureIncludeUsage(rawPrepared) : rawPrepared;
  const hops = plan.hops.map(normalizeHop);
  const startTime = Date.now();
  // 首字节样本（分钟桶，与 /pair 页同一份内存采样，只上报 plan/report）：
  // 只统计「最终交给客户端的那个响应」的头到手时刻 —— 换 hop 的失败尝试只进 failures。
  // upstream = 开始发送 → 响应头；e2e = 客户端请求到达 relay → 响应头（含客户端上传与 plan 往返）。
  // retained 兜底透传不采样：那份 headers 在若干跳之前就到了，算进来会得到一个无意义的数。
  // 已知例外：非流式 2xx 之后的整包读体超限/中断会给客户端回 502，但样本已经按上游头时
  // 刻记了（极罕见路径，e2e 会略微偏高，不为可观测性指标加状态位）。
  const sampleFirstReply = (attemptStartedAt: number): void => {
    const now = Date.now();
    recordRtt("upstream", now - attemptStartedAt);
    if (opts.receivedAt !== undefined) recordRtt("e2e", now - opts.receivedAt);
  };
  // 探针：stage 表示当前卡在哪一步；watchdog 每分钟把它打出来（finish 里清掉）
  const trace = { stage: "dispatch", chunks: 0, contentTokens: 0 };
  let watchdogLines = 0;
  const watchdog = setInterval(() => {
    if (watchdogLines >= STALL_WARN_MAX_LINES) return;
    watchdogLines += 1;
    // chunks / content 是区分「上游只发 SSE 心跳」与「真的在吐内容但客户端慢」的关键：
    // chunks 在涨而 content 不涨 = 只有心跳/注释帧（永不收尾的典型形态）
    const flow = trace.chunks > 0 ? ` chunks=${trace.chunks} content=${trace.contentTokens}` : "";
    console.warn(
      `[relay] rid=${rid} still running after ${watchdogLines}m (${inFlightLine()}): ${trace.stage}${flow} (plan ${plan.planId.slice(0, 8)})`
    );
  }, STALL_WARN_INTERVAL_MS);
  watchdog.unref?.();
  const failures: Failure[] = [];
  let retained: { bytes: Uint8Array; headers: Headers; status: number } | null = null;
  // 保留响应来自哪个 hop（全链耗尽时用它写零 token 的 no_usage 记录，与直连同口径）
  let retainedBy: ReportPayload["winner"] = null;
  // 403/404 命中的 upstream：跳过它的剩余 key（直连侧语义）。hop 列表按 upstream 分组升序，
  // 所以单个 id 就够——不会出现跳过一个 upstream 后又回到它的情况。
  let skipUpstream: number | null = null;

  const finish: FinishFn = (status, winner, usage, extra) => {
    clearInterval(watchdog);
    inFlight.delete(rid);
    if (watchdogLines > 0) {
      // 慢请求（超过探针阈值）也留一行总账：区分「卡了但最终成功」与「永远不收尾」
      console.warn(
        `[relay] rid=${rid} slow request: ${Math.round((Date.now() - startTime) / 1000)}s total, status=${
          extra?.label ?? status
        }`
      );
    }
    const payload: ReportPayload = {
      planId: plan.planId,
      status,
      winner,
      failures,
      usage,
      latencyMs: Date.now() - startTime,
      ttftMs: extra?.ttftMs ?? null,
      responseId: extra?.responseId ?? null,
    };
    sendReport(opts.deviceToken, payload);
    opts.onOutcome?.(extra?.label ?? status);
  };

  hopLoop: for (const hop of hops) {
    if (skipUpstream !== null && hop.upstreamId === skipUpstream) continue;
    const lease: LeasePayload | null = resolveHopLease(hop, plan, opts.devicePrivateKeyPem);
    if (!lease || isLeaseExpired(lease)) {
      // lease 解不开/过期：本端问题，不算上游失败（不参与健康判定）
      console.warn(`[relay] rid=${rid} hop ${hop.hopIndex}: lease unavailable or expired`);
      continue;
    }
    if (lease.requiresPrivateNetwork && !privateUpstreamsAllowed()) {
      console.warn(`[relay] rid=${rid} hop ${hop.hopIndex}: private upstream blocked by local policy`);
      continue;
    }
    try {
      assertOutboundUrlAllowed(lease.url, "upstream");
      if (lease.proxyUrl) assertOutboundUrlAllowed(lease.proxyUrl, "proxy");
    } catch {
      console.warn(`[relay] rid=${rid} hop ${hop.hopIndex}: outbound URL rejected`);
      continue;
    }

    const body = rewriteBodyModel(prepared, hop.realModel);
    for (let attempt = 0; attempt < hop.retries; attempt++) {
      let resp: Response;
      const attemptStartedAt = Date.now();
      trace.stage = `waiting-headers hop ${hop.hopIndex} up${hop.upstreamId} attempt ${attempt + 1}/${hop.retries}`;
      try {
        resp = await outboundFetch(lease.url, {
          method: request.method,
          headers: buildHopHeaders(request.headers, lease),
          body: body.length > 0 ? body : null,
          duplex: "half",
          redirect: "manual",
          scope: "upstream",
          dispatcher: getOutboundDispatcher(lease.proxyUrl),
          signal: hop.timeoutMs ? AbortSignal.timeout(hop.timeoutMs) : request.signal,
        } as never);
      } catch (err) {
        const cause = classifyFailureCause(err);
        logHopAttempt(
          rid,
          hop,
          attempt,
          Date.now() - attemptStartedAt,
          `${cause}: ${err instanceof Error ? err.message : String(err)}`
        );
        failures.push({
          hopIndex: hop.hopIndex,
          upstreamId: hop.upstreamId,
          keyId: hop.keyId,
          status: null,
          bodyKind: null,
          cause,
        });
        // 首字节/整体超时：这个 (upstream, key) 已经证明「连上了但迟迟不给东西」，
        // 同一 key 再等一轮只会把客户端卡更久 → 直接换下一个 hop（不再重试同一个 key）。
        // 要不要继续试后续 hop 仍由 plan 的 continueOn 决定。
        if (cause === "timeout") break;
        // 重试决策读 plan 字段（与状态码同一条路径）：continueOn 不含该 cause 时
        // plan 决定终止全链（无响应可透传，与 4xx-other 口径同）。
        if (!matchesCondition(hop.continueOn, -1, cause)) break hopLoop;
        continue;
      }

      if (is3xx(resp.status)) {
        // 手动模式：3xx 一律视为失败（防 key 跨源泄露），不跟随、不保留
        logHopAttempt(rid, hop, attempt, Date.now() - attemptStartedAt, `status ${resp.status}`);
        failures.push({
          hopIndex: hop.hopIndex,
          upstreamId: hop.upstreamId,
          keyId: hop.keyId,
          status: resp.status,
          bodyKind: bodyKindOf(resp.headers),
          cause: "http",
        });
        await resp.body?.cancel().catch(() => {});
        break;
      }

      if (is2xx(resp.status)) {
        sampleFirstReply(attemptStartedAt);
        return await passThroughSuccess(resp, hop, { ...opts, prepared }, finish, startTime, trace);
      }

      failures.push({
        hopIndex: hop.hopIndex,
        upstreamId: hop.upstreamId,
        keyId: hop.keyId,
        status: resp.status,
        bodyKind: bodyKindOf(resp.headers),
        cause: "http",
      });
      logHopAttempt(rid, hop, attempt, Date.now() - attemptStartedAt, `status ${resp.status}`);
      if (matchesCondition(hop.continueOn, resp.status)) {
        // 保留规则（与直连 fallbackBusinessResponse 同口径）：
        // - last-4xx：只保留 403/404（401/429/5xx 直连都 cancel 掉了）
        // - last-business（subresource）：另加 429/5xx
        const keep =
          resp.status !== 401 &&
          (hop.passthrough === "last-business" || resp.status === 403 || resp.status === 404);
        if (keep) {
          trace.stage = `reading-error-body hop ${hop.hopIndex} up${hop.upstreamId}`;
          retained = await bufferRetained(resp);
          retainedBy = { hopIndex: hop.hopIndex, upstreamId: hop.upstreamId, keyId: hop.keyId };
        } else await resp.body?.cancel().catch(() => {});
        // 同 key 重试只给 429/5xx；403/404 是 upstream 级判定 → 跳过它的剩余 key；401 等只换 key
        if (resp.status === 429 || resp.status >= 500) continue;
        if (hop.skipSiblingsOn.includes(String(resp.status))) skipUpstream = hop.upstreamId;
        break;
      }
      // 不在 continueOn（即 stopOn 的 "4xx-other"）：业务错误直接透传并终止全链
      //（与直连把 lastResponse 当成功落点同口径；不继续试其他 upstream，否则会把
      // 客户端参数错误放大成“多跳重试 + 最终 502”）。
      // 直连在这个 4xx 透传路径上会写一条零 token 的 no_usage 记录，relay 用同样形状的
      // report 复现（usage 全零 + hasUsage:false + winner = 该 hop）。
      // 采样在 bufferRetained 之前：要的是响应头到手时刻，不含读错误体
      sampleFirstReply(attemptStartedAt);
      const passthrough = await bufferRetained(resp);
      trace.stage = `passthrough hop ${hop.hopIndex} up${hop.upstreamId}`;
      finish(
        "failed",
        { hopIndex: hop.hopIndex, upstreamId: hop.upstreamId, keyId: hop.keyId },
        { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, hasUsage: false },
        { label: String(resp.status) }
      );
      // 同尾部透传：body 可能截断，剥 content-length（见函数尾注释）
      const passHeaders = new Headers(passthrough.headers);
      passHeaders.delete("content-length");
      return new Response(new Blob([new Uint8Array(passthrough.bytes)]), {
        status: passthrough.status,
        headers: passHeaders,
      });
    }
  }

  finish("failed", retained ? retainedBy : null, retained
    ? { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, hasUsage: false }
    : null, { label: retained ? String(retained.status) : "502" });
  if (retained) {
    // 全链耗尽但最后一份业务 4xx 还在：原响应透传 + 记一条零 token 的 no_usage
    //（直连 fallbackBusinessResponse 路径同样会写这条记录）。
    // content-length 必须删：body 可能已按 256KB 上限截断，保留会让长度/实际字节不符
    //（content-encoding 保留：截断的 gzip 流与连接截断同形，客户端按正常截断处理）。
    const headers = new Headers(retained.headers);
    headers.delete("content-length");
    headers.set("cache-control", "no-store");
    return new Response(new Blob([new Uint8Array(retained.bytes)]), { status: retained.status, headers });
  }
  return errorResponse(502, "upstream_error", "Upstream request failed");
}

function buildHopHeaders(clientHeaders: Headers, lease: LeasePayload): Headers {
  const headers = buildUpstreamHeaders(clientHeaders, lease.protocol, lease.apiKey);
  for (const [name, value] of Object.entries(lease.headers)) headers.set(name, value);
  return headers;
}

async function passThroughSuccess(
  resp: Response,
  hop: PlanHopWire,
  opts: ExecuteOptions,
  finish: FinishFn,
  startTime: number,
  trace: { stage: string; chunks: number; contentTokens: number }
): Promise<Response> {
  const { prepared } = opts;
  const winner = { hopIndex: hop.hopIndex, upstreamId: hop.upstreamId, keyId: hop.keyId };
  const headers = new Headers({ "cache-control": "no-store", "x-accel-buffering": "no" });
  copyHeader(resp.headers, headers, "content-type");
  copyHeader(resp.headers, headers, "x-ratelimit-remaining-requests");
  copyHeader(resp.headers, headers, "x-ratelimit-remaining-tokens");

  // responses 子资源：无 model、不解析 usage、不改写（与直连同口径）
  if (hop.realModel === null) {
    finish("ok", winner, null, { label: "ok" });
    return new Response(resp.body, { status: resp.status, headers });
  }

  const virtualModel =
    prepared.model !== null && prepared.model !== hop.realModel ? prepared.model : null;
  const isStreaming = (resp.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream");

  if (!resp.body) {
    // 2xx 但无响应体：拿不到 usage，与直连同口径走估算兑底（input 仍有值 → estimated）
    finish("ok", winner, resolveSuccessUsage(null, () => 0, prepared.estimatedInputTokens), {
      label: "ok",
    });
    return new Response(null, { status: resp.status, headers });
  }

  if (isStreaming) {
    const protocol = prepared.protocol;
    const extractor = new StreamUsageExtractor(protocol);
    trace.stage = `streaming hop ${hop.hopIndex} up${hop.upstreamId}`;
    const rewriter = virtualModel ? createSseModelRewriter(protocol, virtualModel) : null;
    const reader = resp.body.getReader();
    const idleTimeoutMs = opts.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    let ttftMs: number | null = null;
    let responseComplete = false;
    let interrupted = false;
    let clientAborted = false;
    // 响应完整后才断开（已见 [DONE] / response.completed / message_stop）不算 client_aborted
    // ——客户端拿到终止事件就挂断是常态，与直连 proxy.ts 的 isAbortAfterComplete 同口径。
    // 少了这层会把「正常收尾」记成 client_aborted 并丢掉这条 usage。
    const isAbortAfterComplete = () => responseComplete || extractor.sawTerminal;

    // 入站的 request.signal 是长寿命的（请求收完也不 abort）：挂在它上面的监听器必须显式移除，
    // 否则该信号被 undici 的 requestFinalizer 持有值钉住后，闭包里的 prepared（含 1.5MB+ 请求体）
    // 与整个 ExecuteOptions 就永远不可回收 —— relay 的 RSS 会按请求体大小线性涨到 OOM。
    let onAbort: (() => void) | null = () => {
      if (!isAbortAfterComplete()) clientAborted = true;
      void reader.cancel().catch(() => {});
    };
    const detachAbort = () => {
      if (!onAbort) return;
      opts.request.signal.removeEventListener("abort", onAbort);
      onAbort = null;
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        opts.request.signal.addEventListener("abort", onAbort!);
        const pump = async () => {
          try {
            for (;;) {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const read = await Promise.race([
                reader.read(),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(
                    () => reject(new Error("stream idle timeout")),
                    idleTimeoutMs
                  );
                }),
              ]).finally(() => clearTimeout(timer));
              const { done, value } = read;
              if (done) break;
              if (ttftMs === null) ttftMs = Date.now() - startTime;
              extractor.feed(value);
              trace.chunks += 1;
              trace.contentTokens = extractor.contentTokens;
              controller.enqueue(rewriter ? rewriter.transform(value) : value);
            }
            if (rewriter) {
              const rest = rewriter.flush();
              if (rest.length > 0) controller.enqueue(rest);
            }
            responseComplete = true;
            controller.close();
          } catch {
            if (!isAbortAfterComplete()) interrupted = true;
            await reader.cancel().catch(() => {});
            controller.error(new Error("stream interrupted"));
          }
        };
        void pump().finally(() => {
          detachAbort();
          const status = clientAborted
            ? "client_aborted"
            : interrupted
              ? "stream_interrupted"
              : "ok";
          // 不估算：中断时 output 可能缺尾部，残缺估算值写进统计比零更好？不——与直连
          // 同口径「中断不估算」；但已解析到的 usage 仍然上报（直连 toRecordUsage 也沿用
          // 已解析值），中心据此写一条带中断 status 的记录（不再整行丢弃）。
          const parsed = extractor.finish();
          finish(
            status,
            winner,
            status === "ok"
              ? resolveSuccessUsage(parsed, () => extractor.contentTokens, prepared.estimatedInputTokens)
              : toInterruptUsage(parsed),
            {
              ttftMs,
              responseId: extractor.responseId ?? null,
              label: status,
            }
          );
        });
      },
      cancel() {
        detachAbort();
        if (!isAbortAfterComplete()) clientAborted = true;
        void reader.cancel().catch(() => {});
      },
    });
    return new Response(stream, { status: resp.status, headers });
  }

  // 非流式：整包缓冲（上限 centerMaxResponseBufferMb，缺省/非法兑退 50MB）→ model 区间改写 → 顶层 usage 切片解析
  // 直连用的是自己的 50MB 常量（proxy.ts），两者同值只因中心常量也是 50；这个上限护的是
  // 上游可控数据的内存占用，策略字段异常时兑退而非放开。
  const policyMb = opts.plan.policy?.centerMaxResponseBufferMb;
  const maxResponseBytes =
    typeof policyMb === "number" && Number.isFinite(policyMb) && policyMb > 0 && policyMb <= 1024
      ? policyMb * 1024 * 1024
      : MAX_NON_STREAMING_RESPONSE_BYTES;
  const chunks: Uint8Array[] = [];
  let total = 0;
  trace.stage = `buffering hop ${hop.hopIndex} up${hop.upstreamId}`;
  const reader = resp.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxResponseBytes) {
        await reader.cancel().catch(() => {});
        // 上游已产生真实输出但读不完：与直连同口径记 stream_interrupted（超限的 throw 走同个 catch），
        // 不发 report 会让 device_plans 预留空等到期清扫、真实 usage 丢失、健康不标。
        // 零 token 上报：中心仍写一条带中断 status 的记录（与直连一致）。
        finish("stream_interrupted", winner, toInterruptUsage(null), { label: "stream_interrupted" });
        return errorResponse(502, "upstream_error", "Upstream response exceeds size limit");
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    finish("stream_interrupted", winner, toInterruptUsage(null), { label: "stream_interrupted" });
    return errorResponse(502, "upstream_error", "Upstream response interrupted");
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const rewritten = virtualModel
    ? rewriteModelNonStreamingBytes(bytes, prepared.protocol, virtualModel)
    : bytes;
  const usage = resolveSuccessUsage(
    usageFromBytes(bytes, prepared.protocol),
    () => estimateOutputTokens(new TextDecoder().decode(bytes), prepared.protocol),
    prepared.estimatedInputTokens
  );
  const responseId = responseIdFromBytes(bytes);
  finish("ok", winner, usage, { responseId, label: "ok" });
  return new Response(new Blob([new Uint8Array(rewritten)]), { status: resp.status, headers });
}
