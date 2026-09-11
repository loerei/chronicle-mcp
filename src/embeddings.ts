import { pipeline, env } from "@huggingface/transformers";
import path from "node:path";
import os from "node:os";

// Normalize cache directory for Windows compatibility (avoid mixed slashes)
env.cacheDir = path.resolve(os.homedir(), ".cache", "huggingface");

export const EMBEDDING_DIMENSION = 384;
export const EMBEDDING_BLOB_SIZE = 1536; // 384 dimensions * 4 bytes per Float32

/**
 * Serializes a 384-dimensional vector (Float32Array or number[]) into an exact 1,536-byte binary Buffer.
 */
export function vectorToBlob(vector: Float32Array | number[]): Buffer {
  if (vector.length !== EMBEDDING_DIMENSION) {
    throw new Error(
      `Invalid vector dimension: expected ${EMBEDDING_DIMENSION}, received ${vector.length}`
    );
  }

  if (vector instanceof Float32Array) {
    if (vector.byteOffset % 4 === 0 && vector.byteLength === EMBEDDING_BLOB_SIZE) {
      return Buffer.from(vector.buffer, vector.byteOffset, EMBEDDING_BLOB_SIZE);
    }
    const aligned = new Float32Array(vector);
    return Buffer.from(aligned.buffer, aligned.byteOffset, EMBEDDING_BLOB_SIZE);
  }

  const float32 = new Float32Array(vector);
  return Buffer.from(float32.buffer, float32.byteOffset, EMBEDDING_BLOB_SIZE);
}

/**
 * Deserializes a 1,536-byte binary Buffer into a Float32Array.
 * Utilizes a zero-copy view when 4-byte memory aligned, with safe copy fallback.
 */
export function blobToVector(blob: Buffer): Float32Array {
  if (blob.byteLength !== EMBEDDING_BLOB_SIZE) {
    throw new Error(
      `Invalid embedding blob byte length: expected ${EMBEDDING_BLOB_SIZE}, received ${blob.byteLength}`
    );
  }

  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, EMBEDDING_DIMENSION);
  }

  // Safe fallback for unaligned buffer slices: copy into aligned ArrayBuffer
  const copyBuffer = new ArrayBuffer(EMBEDDING_BLOB_SIZE);
  new Uint8Array(copyBuffer).set(
    new Uint8Array(blob.buffer, blob.byteOffset, EMBEDDING_BLOB_SIZE)
  );
  return new Float32Array(copyBuffer, 0, EMBEDDING_DIMENSION);
}

/**
 * Computes cosine similarity between two float vectors.
 * Handles both Float32Array and number[] arrays with zero-magnitude guard.
 */
export function cosineSimilarityFloat32(
  a: Float32Array | number[],
  b: Float32Array | number[]
): number {
  if (a.length !== b.length) {
    throw new Error(`Vector length mismatch: ${a.length} vs ${b.length}`);
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    const valA = a[i];
    const valB = b[i];
    dotProduct += valA * valB;
    normA += valA * valA;
    normB += valB * valB;
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  const sim = dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isNaN(sim) ? 0 : sim;
}

let extractorPromise: Promise<any> | null = null;

export async function getExtractor(): Promise<any> {
  if (!extractorPromise) {
    extractorPromise = pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", {
      device: "cpu",
      dtype: "fp32",
    });
  }
  return extractorPromise;
}

export async function getEmbedding(text: string): Promise<number[]> {
  const pipe = await getExtractor();
  const safeText = typeof text === "string" && text.trim().length > 0 ? text : " ";
  const output = await pipe(safeText, {
    pooling: "mean",
    normalize: true,
    truncation: true,
    max_length: 512,
  });
  return Array.from(output.data);
}

export interface EmbeddingClient {
  embed(texts: string[]): Promise<number[][]>;
}

export class TransformersEmbeddingClient implements EmbeddingClient {
  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const pipe = await getExtractor();
    const batchSize = 16;
    const results: number[][] = [];

    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const safeBatch = batch.map((t) => (typeof t === "string" && t.trim().length > 0 ? t : " "));
      const output = await pipe(safeBatch, {
        pooling: "mean",
        normalize: true,
        truncation: true,
        max_length: 512,
      });

      if (safeBatch.length === 1) {
        results.push(Array.from(output.data));
      } else {
        for (let b = 0; b < safeBatch.length; b++) {
          const slice = output.data.subarray(b * EMBEDDING_DIMENSION, (b + 1) * EMBEDDING_DIMENSION);
          results.push(Array.from(slice));
        }
      }
    }
    return results;
  }
}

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
    return texts.map(text => {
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

let currentClient: EmbeddingClient = new TransformersEmbeddingClient();

export function getEmbeddingClient(): EmbeddingClient {
  return currentClient;
}

export function setEmbeddingClient(client: EmbeddingClient): void {
  currentClient = client;
}

