import assert from "node:assert";
import { describe, it } from "vitest";
import { EMBEDDING_DIMENSION, TransformersEmbeddingClient } from "../../embeddings.js";

describe("TransformersEmbeddingClient Integration Tests (Live ONNX)", () => {
  it("TransformersEmbeddingClient returns correct vectors when running", async () => {
    const client = new TransformersEmbeddingClient();
    const result = await client.embed(["test text"]);
    assert.strictEqual(result.length, 1);
    assert.ok(result[0] instanceof Float32Array);
    assert.strictEqual(result[0].length, EMBEDDING_DIMENSION);
    assert.ok(typeof result[0][0] === "number");
  });

  it("TransformersEmbeddingClient batches multi-item inputs and truncates large text", async () => {
    const client = new TransformersEmbeddingClient();
    const largeText = "token ".repeat(5000);
    const inputs = ["first turn", largeText, "third turn", ""];
    const results = await client.embed(inputs);

    assert.strictEqual(results.length, 4);
    for (let i = 0; i < 4; i++) {
      assert.ok(results[i] instanceof Float32Array);
      assert.strictEqual(results[i].length, EMBEDDING_DIMENSION);
      assert.ok(typeof results[i][0] === "number");
      assert.ok(!Number.isNaN(results[i][0]));
    }
  });

  it("TransformersEmbeddingClient handles concurrent embed calls reusing singleton pipeline", async () => {
    const client = new TransformersEmbeddingClient();
    const [resA, resB] = await Promise.all([
      client.embed(["concurrent batch 1 text A", "concurrent batch 1 text B"]),
      client.embed(["concurrent batch 2 text C"]),
    ]);

    assert.strictEqual(resA.length, 2);
    assert.strictEqual(resB.length, 1);
    assert.ok(resA[0] instanceof Float32Array);
    assert.ok(resB[0] instanceof Float32Array);
    assert.strictEqual(resA[0].length, EMBEDDING_DIMENSION);
    assert.strictEqual(resB[0].length, EMBEDDING_DIMENSION);
  });
});
