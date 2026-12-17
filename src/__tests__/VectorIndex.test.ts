import { describe, expect, it } from "vitest";
import {
  DEFAULT_EMBEDDING_DIMENSION,
  decodeVectorBlob,
  encodeVectorBlob,
  normalizeUnitVector,
  VectorIndex,
} from "../storage/vector-index.js";

describe("VectorIndex Binary Framing & Option Validation", () => {
  it("validates encodeVectorBlob and decodeVectorBlob boundary contracts", () => {
    expect(() => encodeVectorBlob([])).toThrow(RangeError);
    expect(() => encodeVectorBlob(new Float32Array(0))).toThrow(RangeError);
    expect(() => encodeVectorBlob(new Float32Array(5), 4)).toThrow(RangeError);
    expect(() => encodeVectorBlob([1], 0)).toThrow(RangeError);
    expect(() => encodeVectorBlob([1], -1)).toThrow(RangeError);
    expect(() => encodeVectorBlob([1], 1.5)).toThrow(RangeError);

    // Short-vector zero-padding
    const paddedBuf = encodeVectorBlob([1, 2], 4);
    expect(paddedBuf.byteLength).toBe(16);
    const decodedPadded = decodeVectorBlob(paddedBuf, 4);
    expect(decodedPadded).not.toBeNull();
    expect(Array.from(decodedPadded ?? [])).toEqual([1, 2, 0, 0]);

    // Invalid dim values return null in decodeVectorBlob
    expect(decodeVectorBlob(paddedBuf, 0)).toBeNull();
    expect(decodeVectorBlob(paddedBuf, -1)).toBeNull();
    expect(decodeVectorBlob(paddedBuf, 1.5)).toBeNull();

    // Malformed byte length returns null
    expect(decodeVectorBlob(new Uint8Array(100), DEFAULT_EMBEDDING_DIMENSION)).toBeNull();

    // Unaligned byteOffset === 1 view decodes exact float values
    const srcFloats = new Float32Array(DEFAULT_EMBEDDING_DIMENSION);
    for (let i = 0; i < DEFAULT_EMBEDDING_DIMENSION; i++) {
      srcFloats[i] = (i + 1) * 0.125;
    }
    const rawBytes = new Uint8Array(srcFloats.buffer, srcFloats.byteOffset, srcFloats.byteLength);
    const unalignedBacking = new ArrayBuffer(1 + DEFAULT_EMBEDDING_DIMENSION * 4);
    const unalignedView = new Uint8Array(unalignedBacking, 1, DEFAULT_EMBEDDING_DIMENSION * 4);
    unalignedView.set(rawBytes);
    expect(unalignedView.byteOffset).toBe(1);

    const decodedUnaligned = decodeVectorBlob(unalignedView, DEFAULT_EMBEDDING_DIMENSION);
    expect(decodedUnaligned).not.toBeNull();
    expect(decodedUnaligned?.length).toBe(DEFAULT_EMBEDDING_DIMENSION);
    for (let i = 0; i < DEFAULT_EMBEDDING_DIMENSION; i++) {
      expect(decodedUnaligned?.[i]).toBe(srcFloats[i]);
    }
  });

  it("normalizes unit vectors non-mutatingly with zero-magnitude and non-finite guards", () => {
    const input = new Float32Array([3, 4, 0, 0]);
    const unit = normalizeUnitVector(input);
    expect(input[0]).toBe(3);
    expect(input[1]).toBe(4);
    expect(unit[0]).toBeCloseTo(0.6, 6);
    expect(unit[1]).toBeCloseTo(0.8, 6);

    const zero = normalizeUnitVector(new Float32Array([0, 0, 0, 0]));
    expect(Array.from(zero)).toEqual([0, 0, 0, 0]);

    const nanVec = normalizeUnitVector(new Float32Array([Number.NaN, 1, 0, 0]));
    expect(Array.from(nanVec)).toEqual([0, 0, 0, 0]);
  });

  it("validates VectorIndex sq8Threshold fail-fast", () => {
    expect(new VectorIndex().mode).toBe("empty");
    expect(new VectorIndex({ sq8Threshold: 0 }).mode).toBe("empty");
    for (const invalid of [-1, 1.5, 1e21, Number.NaN]) {
      expect(() => new VectorIndex({ sq8Threshold: invalid })).toThrow(RangeError);
    }
  });
});
