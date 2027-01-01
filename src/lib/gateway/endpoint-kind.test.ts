import { describe, it, expect } from "vitest";
import { classifyEndpointKind } from "./endpoint-kind";

describe("classifyEndpointKind", () => {
  it("embeddings 路径（OpenAI / 兼容中转）", () => {
    expect(classifyEndpointKind("/v1/embeddings")).toBe("embeddings");
    expect(classifyEndpointKind("/v1/embedding")).toBe("embeddings");
    expect(classifyEndpointKind("/raw/v1/embeddings?key=x")).toBe("embeddings");
  });

  it("Gemini embedding 端点（:embedContent 后缀）", () => {
    expect(classifyEndpointKind("/v1beta/models/text-embedding-004:embedContent")).toBe("embeddings");
    expect(classifyEndpointKind("/v1beta/models/text-embedding-004:batchEmbedContents")).toBe(
      "embeddings"
    );
  });

  it("rerank 路径（v1/v2 与 /raw 透传）", () => {
    expect(classifyEndpointKind("/v1/rerank")).toBe("rerank");
    expect(classifyEndpointKind("/v2/rerank")).toBe("rerank");
    expect(classifyEndpointKind("/raw/v1/rerank")).toBe("rerank");
  });

  it("其余端点返回 null（有 output 语义）", () => {
    expect(classifyEndpointKind("/v1/chat/completions")).toBeNull();
    expect(classifyEndpointKind("/v1/messages")).toBeNull();
    expect(classifyEndpointKind("/v1beta/models/gemini-2.5-pro:generateContent")).toBeNull();
    expect(classifyEndpointKind("/v1/systemone")).toBeNull();
    expect(classifyEndpointKind("")).toBeNull();
  });

  it("只匹配路径段，不误伤含关键字的 model 段以外的路径", () => {
    expect(classifyEndpointKind("/v1/embeddings-extra")).toBeNull();
    expect(classifyEndpointKind("/v1/reranking")).toBeNull();
  });
});
