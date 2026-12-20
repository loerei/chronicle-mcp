import { DEFAULT_EMBEDDING_MODEL, EMBEDDING_DIMENSION, type EmbeddingClient } from "../../embeddings.js";

export class MockEmbeddingClient implements EmbeddingClient {
  readonly modelName: string;
  private readonly mockVectors: Map<string, Float32Array> = new Map();
  private dimension: number = EMBEDDING_DIMENSION;

  constructor(dimension: number = EMBEDDING_DIMENSION, modelName: string = DEFAULT_EMBEDDING_MODEL) {
    this.dimension = dimension;
    this.modelName = modelName;
  }

  setMockVector(text: string, vector: Float32Array | number[]): void {
    if (vector.length !== this.dimension) {
      throw new Error(`Invalid mock vector dimension: expected ${this.dimension}, received ${vector.length}`);
    }
    this.mockVectors.set(text, vector instanceof Float32Array ? vector : Float32Array.from(vector));
  }

  setMockDimension(dim: number): void {
    this.dimension = dim;
  }

  reset(): void {
    this.mockVectors.clear();
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      if (this.mockVectors.has(text)) {
        return this.mockVectors.get(text)!;
      }
      // Deterministic length-384 fallback vector based on string hash
      const vec = new Float32Array(this.dimension);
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
