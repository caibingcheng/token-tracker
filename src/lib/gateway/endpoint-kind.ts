// 端点类型归类：只区分「usage 结构上不含 output」的端点（embeddings / rerank）。
// 这是端点级确定性属性（由 path 决定，不看 model 名、不看单条记录的 token 值），
// 落库后在展示层决定是否展示 Output——而不是逐条按 output_tokens === 0 猜。
export type EndpointKind = "embeddings" | "rerank";

const EMBEDDINGS_PATH = /(^|\/)embeddings?(\/|$)/;
const RERANK_PATH = /(^|\/)reranks?(\/|$)/;
// Gemini 的 embedding 端点是 `models/<id>:embedContent` / `:batchEmbedContents`（无 usageMetadata）
const GEMINI_EMBEDDING_MARKERS = [":embedcontent", ":batchembedcontents"];

// path 为网关内层路径（已剥 /raw、已含 query 也可），非 embeddings/rerank 端点返回 null
export function classifyEndpointKind(path: string): EndpointKind | null {
  const pathname = (path.split("?")[0] ?? "").toLowerCase();
  if (GEMINI_EMBEDDING_MARKERS.some((marker) => pathname.includes(marker))) return "embeddings";
  if (EMBEDDINGS_PATH.test(pathname)) return "embeddings";
  if (RERANK_PATH.test(pathname)) return "rerank";
  return null;
}
