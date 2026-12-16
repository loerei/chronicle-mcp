import { EMBEDDING_DIMENSION, type EmbeddingClient } from "../../embeddings.js";

export class MockEmbeddingClient implements EmbeddingClient {
  private readonly mockVectors: Map<string, number[]> = new Map();
  private dimension: number = EMBEDDING_DIMENSION;

  constructor(dimension: number = EMBEDDING_DIMENSION) {
    this.dimension = dimension;
  }

  setMockVector(text: string, vector: number[]): void {
    if (vector.length !== this.dimension) {
      throw new Error(
        `Invalid mock vector dimension: expected ${this.dimension}, received ${vector.length}`
      );
    }
    this.mockVectors.set(text, vector);
  }

  setMockDimension(dim: number): void {
    this.dimension = dim;
  }

  reset(): void {
    this.mockVectors.clear();
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      if (this.mockVectors.has(text)) {
        return this.mockVectors.get(text)!;
      }
      // Deterministic length-384 fallback vector based on string hash
      const vec = new Array(this.dimension).fill(0);
      let hash = 0;
      for (let i = 0; i < text.length; i++) {
        hash = Math.trunc((hash << 5) - hash + (text.codePointAt(i) || 0));
      }
      const val = ((Math.abs(hash) % 1000) + 1) / 1001;
      vec[0] = val;
      vec[1] = Math.sqrt(Math.max(0, 1 - val * val));
      return vec;
    });
  }
}
