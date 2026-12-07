import { describe, it, expect } from "vitest";
import {
  parseOpenAiNonStreaming,
  parseOpenAiStreaming,
  parseAnthropicNonStreaming,
  parseAnthropicStreaming,
  parseGeminiNonStreaming,
  parseGeminiStreaming,
  parseSseEvents,
} from "./index";

describe("OpenAI parser", () => {
  it("parses non-streaming usage", () => {
    const result = parseOpenAiNonStreaming({
      usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 30 } },
    });
    expect(result).toEqual({ inputTokens: 70, outputTokens: 50, cacheRead: 30, cacheWrite: 0, hasUsage: true });
  });

  it("parses responses API non-streaming usage (input_tokens style)", () => {
    const result = parseOpenAiNonStreaming({
      usage: {
        input_tokens: 200,
        output_tokens: 80,
        input_tokens_details: { cached_tokens: 120, cache_write_tokens: 10 },
      },
    });
    expect(result).toEqual({ inputTokens: 80, outputTokens: 80, cacheRead: 120, cacheWrite: 10, hasUsage: true });
  });

  it("handles missing details", () => {
    const result = parseOpenAiNonStreaming({ usage: { prompt_tokens: 10, completion_tokens: 5 } });
    expect(result?.cacheRead).toBe(0);
  });

  it("returns null without usage", () => {
    expect(parseOpenAiNonStreaming({ choices: [] })).toBeNull();
  });

  it("usage 无任何 token 字段（Cohere billed_units）→ null，交给估算兑底", () => {
    expect(parseOpenAiNonStreaming({ usage: { billed_units: { search_units: 1 } } })).toBeNull();
    expect(parseOpenAiNonStreaming({ usage: { prompt_tokens: 0, completion_tokens: 0 } })).toBeNull();
  });

  it("rerank: total_tokens only 全记 input，output 为 0", () => {
    // OpenRouter / SiliconFlow / DashScope / 旧版 vLLM 的 rerank 响应形状
    const result = parseOpenAiNonStreaming({ usage: { search_units: 1, total_tokens: 150 } });
    expect(result).toEqual({
      inputTokens: 150,
      outputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      hasUsage: true,
    });
  });

  it("prompt/completion 存在时不回退 total_tokens", () => {
    const result = parseOpenAiNonStreaming({
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    });
    expect(result).toEqual({
      inputTokens: 20,
      outputTokens: 5,
      cacheRead: 0,
      cacheWrite: 0,
      hasUsage: true,
    });
  });

  it("parses streaming usage from trailing chunk", () => {
    const sse = [
      'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}',
      "",
      'data: {"id":"1","choices":[],"usage":{"prompt_tokens":200,"completion_tokens":80,"prompt_tokens_details":{"cached_tokens":120}}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const result = parseOpenAiStreaming(sse);
    expect(result).toEqual({ inputTokens: 80, outputTokens: 80, cacheRead: 120, cacheWrite: 0, hasUsage: true });
  });

  it("parses responses API streaming usage from response.completed nested usage", () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_1"}}',
      "",
      'data: {"type":"response.output_text.delta","delta":"hi"}',
      "",
      'data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":300,"output_tokens":90,"input_tokens_details":{"cached_tokens":150,"cache_write_tokens":20}}}}',
      "",
    ].join("\n");
    const result = parseOpenAiStreaming(sse);
    expect(result).toEqual({ inputTokens: 150, outputTokens: 90, cacheRead: 150, cacheWrite: 20, hasUsage: true });
  });

  it("returns null when streaming has no usage chunk", () => {
    const sse = 'data: {"id":"1","choices":[{"delta":{"content":"x"}}]}\n\ndata: [DONE]\n\n';
    expect(parseOpenAiStreaming(sse)).toBeNull();
  });
});

describe("Anthropic parser", () => {
  it("parses non-streaming usage", () => {
    const result = parseAnthropicNonStreaming({
      usage: { input_tokens: 300, output_tokens: 90, cache_read_input_tokens: 100, cache_creation_input_tokens: 40 },
    });
    expect(result).toEqual({ inputTokens: 300, outputTokens: 90, cacheRead: 100, cacheWrite: 40, hasUsage: true });
  });

  it("returns null without usage", () => {
    expect(parseAnthropicNonStreaming({ content: [] })).toBeNull();
  });

  it("parses streaming usage from message_start + message_delta", () => {
    const sse = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":250,"cache_read_input_tokens":60,"cache_creation_input_tokens":25}}}',
      "",
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}',
      "",
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":77}}',
      "",
      'event: message_stop\ndata: {"type":"message_stop"}',
      "",
    ].join("\n");
    const result = parseAnthropicStreaming(sse);
    expect(result).toEqual({ inputTokens: 250, outputTokens: 77, cacheRead: 60, cacheWrite: 25, hasUsage: true });
  });

  it("returns null when no usage events", () => {
    const sse = 'data: {"type":"message_stop"}\n\n';
    expect(parseAnthropicStreaming(sse)).toBeNull();
  });
});

describe("Gemini parser", () => {
  it("parses non-streaming usageMetadata", () => {
    const result = parseGeminiNonStreaming({
      usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 120, cachedContentTokenCount: 200 },
    });
    expect(result).toEqual({ inputTokens: 200, outputTokens: 120, cacheRead: 200, cacheWrite: 0, hasUsage: true });
  });

  it("returns null without usageMetadata", () => {
    expect(parseGeminiNonStreaming({ candidates: [] })).toBeNull();
  });

  it("parses streaming usageMetadata (cumulative, last wins)", () => {
    const sse = [
      'data: {"candidates":[{"content":{"parts":[{"text":"a"}]}}]}',
      "",
      'data: {"candidates":[{"content":{"parts":[{"text":"b"}]}}],"usageMetadata":{"promptTokenCount":500,"candidatesTokenCount":150,"cachedContentTokenCount":300}}',
      "",
    ].join("\n");
    const result = parseGeminiStreaming(sse);
    expect(result).toEqual({ inputTokens: 200, outputTokens: 150, cacheRead: 300, cacheWrite: 0, hasUsage: true });
  });
});

describe("parseSseEvents", () => {
  it("parses multiple events and ignores non-data lines", () => {
    const sse = [
      ": comment line",
      "event: message_start",
      'data: {"a":1}',
      "",
      'data: {"b":2}',
      "",
    ].join("\n");
    const events = parseSseEvents(sse);
    expect(events).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it("drops malformed data payloads", () => {
    const sse = 'data: {not-json}\n\ndata: {"ok":true}\n\n';
    expect(parseSseEvents(sse)).toEqual([{ ok: true }]);
  });

  it("returns empty array for empty input", () => {
    expect(parseSseEvents("")).toEqual([]);
  });
});
