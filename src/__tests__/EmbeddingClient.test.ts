import assert from "node:assert";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_EMBEDDING_DIMENSION } from "../storage/vector-index.js";

const mockEnv: { cacheDir?: string } = {};
const mockPipeline = vi.fn();
let transformersImportCount = 0;

vi.mock("@huggingface/transformers", () => {
  transformersImportCount += 1;
  return {
    env: mockEnv,
    pipeline: mockPipeline,
  };
});

describe("EmbeddingClient Lazy Initialization & Contract Tests", () => {
  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    mockPipeline.mockReset();
    delete mockEnv.cacheDir;
    transformersImportCount = 0;
  });

  it("importing src/embeddings.ts triggers zero eager @huggingface/transformers imports or env.cacheDir mutations", async () => {
    const mod = await import("../embeddings.js");

    assert.strictEqual(transformersImportCount, 0);
    assert.strictEqual(mockEnv.cacheDir, undefined);
    assert.strictEqual(mockPipeline.mock.calls.length, 0);

    // Contract exports present
    assert.strictEqual(mod.DEFAULT_EMBEDDING_MODEL, "Xenova/all-MiniLM-L6-v2");
    assert.strictEqual(mod.EMBEDDING_DIMENSION, DEFAULT_EMBEDDING_DIMENSION);

    // Legacy duplicate exports removed
    const modRecord = mod as Record<string, unknown>;
    assert.strictEqual(modRecord.MockEmbeddingClient, undefined);
    assert.strictEqual(modRecord.getEmbedding, undefined);
    assert.strictEqual(modRecord.vectorToBlob, undefined);
    assert.strictEqual(modRecord.blobToVector, undefined);
    assert.strictEqual(modRecord.cosineSimilarityFloat32, undefined);
    assert.strictEqual(modRecord.EMBEDDING_BLOB_SIZE, undefined);
  });

  it("MockEmbeddingClient defaults modelName and returns Float32Array[]", async () => {
    const { DEFAULT_EMBEDDING_MODEL, EMBEDDING_DIMENSION } = await import("../embeddings.js");
    const { MockEmbeddingClient } = await import("./doubles/MockEmbeddingClient.js");

    const client = new MockEmbeddingClient();
    assert.strictEqual(client.modelName, DEFAULT_EMBEDDING_MODEL);

    const result = await client.embed(["hello", "world"]);
    assert.strictEqual(result.length, 2);
    for (const vec of result) {
      assert.ok(vec instanceof Float32Array);
      assert.strictEqual(vec.length, EMBEDDING_DIMENSION);
    }
  });

  it("getExtractor clears cached promise on rejection and recovers on retry", async () => {
    const fakePipe = vi.fn();
    mockPipeline.mockRejectedValueOnce(new Error("transient download failure")).mockResolvedValueOnce(fakePipe);

    const { getExtractor } = await import("../embeddings.js");

    await expect(getExtractor()).rejects.toThrow("transient download failure");
    assert.strictEqual(mockPipeline.mock.calls.length, 1);

    const recovered = await getExtractor();
    assert.strictEqual(recovered, fakePipe);
    assert.strictEqual(mockPipeline.mock.calls.length, 2);
  });

  it("TransformersEmbeddingClient.embed batches 9 texts as [4, 4, 1] and returns exact Float32Array instances", async () => {
    const { DEFAULT_EMBEDDING_MODEL, EMBEDDING_DIMENSION, TransformersEmbeddingClient } = await import(
      "../embeddings.js"
    );

    const batchLengths: number[] = [];
    const expectedVectors: Float32Array[] = Array.from({ length: 9 }, (_, idx) => {
      const vec = new Float32Array(EMBEDDING_DIMENSION);
      vec[0] = idx + 1;
      vec[1] = (idx + 1) * 0.5;
      vec[EMBEDDING_DIMENSION - 1] = -(idx + 1);
      return vec;
    });

    let cursor = 0;
    const pipeCallable = vi.fn(async (batch: string[]) => {
      batchLengths.push(batch.length);
      const data = new Float32Array(batch.length * EMBEDDING_DIMENSION);
      for (let b = 0; b < batch.length; b++) {
        data.set(expectedVectors[cursor + b], b * EMBEDDING_DIMENSION);
      }
      cursor += batch.length;
      return { data };
    });

    mockPipeline.mockResolvedValueOnce(pipeCallable);

    const client = new TransformersEmbeddingClient();
    assert.strictEqual(client.modelName, DEFAULT_EMBEDDING_MODEL);

    const texts = Array.from({ length: 9 }, (_, i) => `text-${i}`);
    const results = await client.embed(texts);

    assert.deepStrictEqual(batchLengths, [4, 4, 1]);
    assert.strictEqual(pipeCallable.mock.calls.length, 3);
    assert.strictEqual(results.length, 9);

    for (let i = 0; i < 9; i++) {
      assert.ok(results[i] instanceof Float32Array, `vector ${i} must be Float32Array`);
      assert.strictEqual(results[i].length, EMBEDDING_DIMENSION);
      assert.deepStrictEqual(results[i], expectedVectors[i]);
    }
  });

  it("getExtractor caches hits on identical (modelName, cacheDir) and recreates when either changes", async () => {
    const pipeA1 = vi.fn();
    const pipeB1 = vi.fn();
    const pipeA2 = vi.fn();

    mockPipeline.mockResolvedValueOnce(pipeA1).mockResolvedValueOnce(pipeB1).mockResolvedValueOnce(pipeA2);

    const { getExtractor } = await import("../embeddings.js");

    const first = await getExtractor("model-a", "/cache-a");
    const hit = await getExtractor("model-a", "/cache-a");
    assert.strictEqual(first, pipeA1);
    assert.strictEqual(hit, pipeA1);
    assert.strictEqual(mockPipeline.mock.calls.length, 1);
    assert.strictEqual(mockEnv.cacheDir, path.resolve("/cache-a"));

    const modelChanged = await getExtractor("model-b", "/cache-a");
    assert.strictEqual(modelChanged, pipeB1);
    assert.strictEqual(mockPipeline.mock.calls.length, 2);
    assert.strictEqual(mockPipeline.mock.calls[1][1], "model-b");
    assert.strictEqual(mockEnv.cacheDir, path.resolve("/cache-a"));

    const cacheChanged = await getExtractor("model-a", "/cache-b");
    assert.strictEqual(cacheChanged, pipeA2);
    assert.strictEqual(mockPipeline.mock.calls.length, 3);
    assert.strictEqual(mockPipeline.mock.calls[2][1], "model-a");
    assert.strictEqual(mockEnv.cacheDir, path.resolve("/cache-b"));
  });
});
