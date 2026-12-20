import os from "node:os";
import path from "node:path";
import { DEFAULT_EMBEDDING_DIMENSION } from "./storage/vector-index.js";

export { DEFAULT_EMBEDDING_DIMENSION as EMBEDDING_DIMENSION } from "./storage/vector-index.js";

export const DEFAULT_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const DEFAULT_EMBEDDING_BATCH_SIZE = 4;

let extractorPromise: Promise<any> | null = null;
let cachedExtractorKey: string | null = null;

function resolveCacheDir(cacheDir?: string): string {
  return cacheDir ? path.resolve(cacheDir) : path.resolve(os.homedir(), ".cache", "huggingface");
}

export async function getExtractor(modelName: string = DEFAULT_EMBEDDING_MODEL, cacheDir?: string): Promise<any> {
  const resolvedCacheDir = resolveCacheDir(cacheDir);
  const cacheKey = `${modelName}\0${resolvedCacheDir}`;
  if (extractorPromise && cachedExtractorKey === cacheKey) {
    return extractorPromise;
  }

  cachedExtractorKey = cacheKey;
  const pending = (async () => {
    const { env, pipeline } = await import("@huggingface/transformers");
    // Normalize cache directory for Windows compatibility (avoid mixed slashes)
    env.cacheDir = resolvedCacheDir;
    return pipeline("feature-extraction", modelName, {
      device: "cpu",
      dtype: "fp32",
    });
  })();

  extractorPromise = pending;
  pending.catch(() => {
    if (extractorPromise === pending) {
      extractorPromise = null;
      cachedExtractorKey = null;
    }
  });

  return pending;
}

export interface EmbeddingClient {
  readonly modelName?: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

export interface TransformersEmbeddingClientOptions {
  modelName?: string;
  cacheDir?: string;
  batchSize?: number;
}

export class TransformersEmbeddingClient implements EmbeddingClient {
  readonly modelName: string;
  private readonly cacheDir?: string;
  private readonly batchSize: number;

  constructor(options: TransformersEmbeddingClientOptions = {}) {
    this.modelName = options.modelName ?? DEFAULT_EMBEDDING_MODEL;
    this.cacheDir = options.cacheDir;
    this.batchSize = options.batchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const pipe = await getExtractor(this.modelName, this.cacheDir);
    const results: Float32Array[] = [];

    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const safeBatch = batch.map((t) => (typeof t === "string" && t.trim().length > 0 ? t : " "));
      const output = await pipe(safeBatch, {
        pooling: "mean",
        normalize: true,
        truncation: true,
        max_length: 512,
      });

      const data = output.data instanceof Float32Array ? output.data : Float32Array.from(output.data);

      if (safeBatch.length === 1) {
        results.push(data.slice(0, DEFAULT_EMBEDDING_DIMENSION));
      } else {
        for (let b = 0; b < safeBatch.length; b++) {
          const start = b * DEFAULT_EMBEDDING_DIMENSION;
          results.push(data.slice(start, start + DEFAULT_EMBEDDING_DIMENSION));
        }
      }
    }
    return results;
  }
}

let currentClient: EmbeddingClient = new TransformersEmbeddingClient();

export function getEmbeddingClient(): EmbeddingClient {
  return currentClient;
}

export function setEmbeddingClient(client: EmbeddingClient): void {
  currentClient = client;
}
