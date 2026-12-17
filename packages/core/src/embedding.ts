export const EMBEDDING_DIMENSIONS = 1536 as const;

/**
 * Pluggable 1536-d embedding. Editorial vectors are produced by Grok Bot
 * teammates outside this process. The local implementation is a deterministic
 * hash so callers can satisfy `vector(1536)` without a paid API.
 */
export interface EmbeddingProvider {
  readonly id: string;
  readonly dimensions: typeof EMBEDDING_DIMENSIONS;
  embed(text: string): Promise<number[]>;
}

export class LocalHashEmbedding implements EmbeddingProvider {
  readonly id = "local-hash-1536";
  readonly dimensions = EMBEDDING_DIMENSIONS;

  async embed(text: string): Promise<number[]> {
    const buckets = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const source = tokens.length > 0 ? tokens : [""];
    for (const token of source) {
      let hash = 2166136261;
      for (let i = 0; i < token.length; i += 1) {
        hash ^= token.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const unsigned = hash >>> 0;
      const index = unsigned % EMBEDDING_DIMENSIONS;
      const sign = (unsigned >>> 8) & 1 ? 1 : -1;
      buckets[index] = (buckets[index] ?? 0) + sign;
    }
    let norm = 0;
    for (const value of buckets) norm += value * value;
    const scale = Math.sqrt(norm) || 1;
    return buckets.map((value) => value / scale);
  }
}
