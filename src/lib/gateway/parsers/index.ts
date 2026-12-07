import type { ParsedUsage } from "./types";

// OpenAI usage 双风格：chat completions（prompt_tokens/completion_tokens）
// 与 responses API（input_tokens/output_tokens）字段命名不同，统一归一化
interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  total_tokens?: number;
}

// rerank 类端点（OpenRouter / SiliconFlow / DashScope / 旧版 vLLM）只回
// usage.total_tokens，没有 prompt/completion 拆分。rerank 无生成侧消耗，
// 全部计入 input，output 保持 0——不这么做会落一条 0 token 的成功记录
// （parser 返回 hasUsage=true，proxy 的估算兜底不会触发）。
function openAiInputTokens(usage: OpenAIUsage): number {
  const explicit = Number(usage.input_tokens ?? usage.prompt_tokens) || 0;
  if (explicit > 0) return explicit;
  if (openAiOutputTokens(usage) > 0) return 0;
  return Number(usage.total_tokens) || 0;
}

function openAiOutputTokens(usage: OpenAIUsage): number {
  return Number(usage.output_tokens ?? usage.completion_tokens) || 0;
}

function openAiCachedTokens(usage: OpenAIUsage): number {
  return (
    Number(usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens) ||
    0
  );
}

export function parseOpenAiNonStreaming(json: unknown): ParsedUsage | null {
  const usage = (json as Record<string, unknown>)?.usage as OpenAIUsage | undefined;
  if (!usage) return null;
  const parsed: ParsedUsage = {
    inputTokens: Math.max(0, openAiInputTokens(usage) - openAiCachedTokens(usage)),
    outputTokens: openAiOutputTokens(usage),
    cacheRead: openAiCachedTokens(usage),
    cacheWrite: Number(usage.input_tokens_details?.cache_write_tokens) || 0,
    hasUsage: true,
  };
  // usage 对象存在但一个 token 字段都没有（Cohere 类只回 meta.billed_units / search_units）：
  // 当作未解析到 usage 返回 null，交给 proxy 的估算兜底（estimate.ts）——否则会落一条
  // hasUsage=true 的 0 token 「成功」记录，且因为 parsed 非空永远不会走到估算分支。
  if (
    parsed.inputTokens + parsed.outputTokens + parsed.cacheRead + parsed.cacheWrite ===
    0
  ) {
    return null;
  }
  return parsed;
}

// 提取 usage：chat 流式为末尾 chunk 顶层 usage（依赖 stream_options.include_usage）；
// responses 流式在 response.completed 事件的嵌套 response.usage 中
function openAiUsageOf(event: unknown): OpenAIUsage | undefined {
  const obj = event as Record<string, unknown> | undefined;
  if (!obj || typeof obj !== "object") return undefined;
  const direct = obj.usage as OpenAIUsage | undefined;
  if (direct && typeof direct === "object") return direct;
  if (obj.type === "response.completed") {
    const nested = (obj.response as Record<string, unknown> | undefined)?.usage as
      | OpenAIUsage
      | undefined;
    if (nested && typeof nested === "object") return nested;
  }
  return undefined;
}

// 流式：末尾 chunk 的 usage 字段（依赖客户端 stream_options.include_usage）
export function parseOpenAiStreaming(sseText: string): ParsedUsage | null {
  const events = parseSseEvents(sseText);
  let lastUsage: OpenAIUsage | null = null;
  for (const event of events) {
    const usage = openAiUsageOf(event);
    if (usage) {
      lastUsage = usage;
    }
  }
  if (!lastUsage) return null;
  return {
    inputTokens: Math.max(0, openAiInputTokens(lastUsage) - openAiCachedTokens(lastUsage)),
    outputTokens: openAiOutputTokens(lastUsage),
    cacheRead: openAiCachedTokens(lastUsage),
    cacheWrite: Number(lastUsage.input_tokens_details?.cache_write_tokens) || 0,
    hasUsage: true,
  };
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export function parseAnthropicNonStreaming(json: unknown): ParsedUsage | null {
  const usage = (json as Record<string, unknown>)?.usage as AnthropicUsage | undefined;
  if (!usage) return null;
  return {
    inputTokens: Number(usage.input_tokens) || 0,
    outputTokens: Number(usage.output_tokens) || 0,
    cacheRead: Number(usage.cache_read_input_tokens) || 0,
    cacheWrite: Number(usage.cache_creation_input_tokens) || 0,
    hasUsage: true,
  };
}

// 流式：message_start 事件带 input usage，message_delta 事件带 output usage
export function parseAnthropicStreaming(sseText: string): ParsedUsage | null {
  const events = parseSseEvents(sseText);
  let input: AnthropicUsage | null = null;
  let outputTokens = 0;
  let found = false;

  for (const event of events as Array<Record<string, unknown>>) {
    const type = event?.type;
    if (type === "message_start") {
      const usage = (event?.message as Record<string, unknown>)?.usage as AnthropicUsage | undefined;
      if (usage) {
        input = usage;
        found = true;
      }
    } else if (type === "message_delta") {
      const usage = event?.usage as AnthropicUsage | undefined;
      if (usage) {
        outputTokens = Number(usage.output_tokens) || 0;
        found = true;
      }
    }
  }

  if (!found) return null;
  return {
    inputTokens: Number(input?.input_tokens) || 0,
    outputTokens,
    cacheRead: Number(input?.cache_read_input_tokens) || 0,
    cacheWrite: Number(input?.cache_creation_input_tokens) || 0,
    hasUsage: true,
  };
}

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
}

export function parseGeminiNonStreaming(json: unknown): ParsedUsage | null {
  const metadata = (json as Record<string, unknown>)?.usageMetadata as GeminiUsageMetadata | undefined;
  if (!metadata) return null;
  return {
    inputTokens: Math.max(0, Number(metadata.promptTokenCount) - (Number(metadata.cachedContentTokenCount) || 0)),
    outputTokens: Number(metadata.candidatesTokenCount) || 0,
    cacheRead: Number(metadata.cachedContentTokenCount) || 0,
    cacheWrite: 0,
    hasUsage: true,
  };
}

// 流式：chunk 的 usageMetadata 为累计值，取最后一个非空
export function parseGeminiStreaming(sseText: string): ParsedUsage | null {
  const events = parseSseEvents(sseText);
  let last: GeminiUsageMetadata | null = null;
  for (const event of events) {
    const metadata = (event as Record<string, unknown>)?.usageMetadata as GeminiUsageMetadata | undefined;
    if (metadata && typeof metadata === "object") {
      last = metadata;
    }
  }
  if (!last) return null;
  return {
    inputTokens: Math.max(0, Number(last.promptTokenCount) - (Number(last.cachedContentTokenCount) || 0)),
    outputTokens: Number(last.candidatesTokenCount) || 0,
    cacheRead: Number(last.cachedContentTokenCount) || 0,
    cacheWrite: 0,
    hasUsage: true,
  };
}

// 解析 SSE 文本为事件 JSON 数组（跳过注释/空行/event: 行）
export function parseSseEvents(sseText: string): unknown[] {
  const events: unknown[] = [];
  let buffer = "";
  for (const line of sseText.split("\n")) {
    if (line.startsWith("data:")) {
      const value = line.slice(5).trimStart();
      if (buffer) buffer += "\n";
      buffer += value;
    } else if (line.trim() === "" && buffer) {
      const parsed = tryParseJson(buffer);
      if (parsed !== undefined) events.push(parsed);
      buffer = "";
    }
  }
  if (buffer) {
    const parsed = tryParseJson(buffer);
    if (parsed !== undefined) events.push(parsed);
  }
  return events;
}

function tryParseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
