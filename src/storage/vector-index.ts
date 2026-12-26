import type { DatabaseSync } from "node:sqlite";

export const DEFAULT_EMBEDDING_DIMENSION = 384;
export const DEFAULT_SQ8_THRESHOLD = 50_000;

export interface VectorIndexOptions {
  sq8Threshold?: number;
}

export type VectorIndexMode = "empty" | "fp32" | "sq8";

export interface VectorIndexHit {
  turnId: number;
  similarity: number;
}

type VectorIndexState =
  | { kind: "empty" }
  | { kind: "fp32"; dim: number; count: number; turnIds: Float64Array; data: Float32Array }
  | { kind: "sq8"; dim: number; count: number; turnIds: Float64Array; data: Int8Array; scales: Float32Array };

export function encodeVectorBlob(vector: Float32Array | number[], dim: number = DEFAULT_EMBEDDING_DIMENSION): Buffer {
  if (!Number.isSafeInteger(dim) || dim <= 0) {
    throw new RangeError(`Embedding dimension must be a positive safe integer, got: ${String(dim)}`);
  }
  if (!vector || vector.length === 0) {
    throw new RangeError("Turn vector must be non-empty");
  }
  if (vector.length > dim) {
    throw new RangeError(`Vector dimension ${vector.length} exceeds expected ${dim}`);
  }
  const aligned =
    vector instanceof Float32Array && vector.length === dim && vector.byteOffset % 4 === 0
      ? vector
      : (() => {
          const buf = new Float32Array(dim);
          buf.set(vector);
          return buf;
        })();
  return Buffer.from(aligned.buffer, aligned.byteOffset, dim * 4);
}

export function decodeVectorBlob(blob: Uint8Array, dim: number, scratch?: Uint8Array): Float32Array | null {
  if (!Number.isSafeInteger(dim) || dim <= 0 || !(blob instanceof Uint8Array)) {
    return null;
  }
  const expectedBytes = dim * 4;
  if (blob.byteLength !== expectedBytes) return null;
  if (blob.byteOffset % 4 === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, dim);
  }
  const aligned =
    scratch && scratch.byteLength === expectedBytes && scratch.byteOffset % 4 === 0
      ? scratch
      : new Uint8Array(expectedBytes);
  aligned.set(blob);
  return new Float32Array(aligned.buffer, aligned.byteOffset, dim);
}

export function normalizeUnitVector(vector: Float32Array): Float32Array {
  const len = vector.length;
  const out = new Float32Array(len);
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const v = vector[i];
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) {
    return out;
  }
  const invNorm = 1 / norm;
  for (let i = 0; i < len; i++) {
    const scaled = vector[i] * invNorm;
    out[i] = Number.isFinite(scaled) ? scaled : 0;
  }
  return out;
}

export class VectorIndex {
  private readonly sq8Threshold: number;
  private state: VectorIndexState = { kind: "empty" };
  private loaded = false;
  private loadedEpoch = -1;
  private loadedDataVersion = -1;

  constructor(options?: VectorIndexOptions) {
    const threshold = options?.sq8Threshold ?? DEFAULT_SQ8_THRESHOLD;
    if (!Number.isSafeInteger(threshold) || threshold < 0) {
      throw new RangeError(`Invalid sq8Threshold: expected non-negative safe integer, got ${String(threshold)}`);
    }
    this.sq8Threshold = threshold;
  }

  get mode(): VectorIndexMode {
    return this.state.kind;
  }

  clear(): void {
    this.state = { kind: "empty" };
    this.loaded = false;
    this.loadedEpoch = -1;
    this.loadedDataVersion = -1;
  }

  private isFresh(db: DatabaseSync, currentEpoch: number): boolean {
    if (!this.loaded || this.loadedEpoch !== currentEpoch) {
      return false;
    }
    const row = db.prepare("PRAGMA data_version;").get() as { data_version?: number } | undefined;
    const currentDataVersion = row?.data_version ?? 0;
    return currentDataVersion === this.loadedDataVersion;
  }

  private load(db: DatabaseSync, currentEpoch: number): void {
    db.exec("SAVEPOINT vec_load;");
    try {
      const meta = db
        .prepare(
          "SELECT COUNT(*) AS cnt, MAX(te.dim) AS dim FROM turn_embeddings te JOIN transcript_turns t ON t.id = te.turn_id WHERE t.is_undone = 0",
        )
        .get() as { cnt?: number; dim?: number | null } | undefined;
      const dataVersion =
        (db.prepare("PRAGMA data_version;").get() as { data_version?: number } | undefined)?.data_version ?? 0;
      const N = meta?.cnt ?? 0;
      const dim = meta?.dim ?? 0;
      if (!N || !dim || !Number.isSafeInteger(dim) || dim <= 0) {
        this.state = { kind: "empty" };
        this.loaded = true;
        this.loadedDataVersion = dataVersion;
        this.loadedEpoch = currentEpoch;
        return;
      }

      const useSq8 = N > this.sq8Threshold;
      const turnIds = new Float64Array(N);
      const fp32Data = useSq8 ? null : new Float32Array(N * dim);
      const sq8Data = useSq8 ? new Int8Array(N * dim) : null;
      const sq8Scales = useSq8 ? new Float32Array(N) : null;
      const scratch = new Uint8Array(dim * 4);
      const unitScratch = new Float32Array(dim);

      const stmt = db.prepare(
        "SELECT te.turn_id, te.vector FROM turn_embeddings te JOIN transcript_turns t ON t.id = te.turn_id WHERE t.is_undone = 0",
      );

      let packedCount = 0;
      for (const rawRow of stmt.iterate()) {
        if (packedCount >= N) break;
        const row = rawRow as { turn_id: number; vector: Uint8Array | null | undefined };
        const vec = row.vector instanceof Uint8Array ? decodeVectorBlob(row.vector, dim, scratch) : null;
        if (!vec) {
          console.error("[Chronicle DB] Skipping malformed turn embedding vector:", {
            operation: "vectorIndex.load",
            turnId: row.turn_id,
            expectedBytes: dim * 4,
            actualBytes: row.vector instanceof Uint8Array ? row.vector.byteLength : 0,
            timestamp: new Date().toISOString(),
          });
          continue;
        }

        let sumSq = 0;
        for (let d = 0; d < dim; d++) {
          const v = vec[d];
          sumSq += v * v;
        }
        const norm = Math.sqrt(sumSq);
        const validNorm = Number.isFinite(norm) && norm > 0;
        const invNorm = validNorm ? 1 / norm : 0;

        const offset = packedCount * dim;
        if (!useSq8 && fp32Data) {
          if (validNorm) {
            for (let d = 0; d < dim; d++) {
              fp32Data[offset + d] = vec[d] * invNorm;
            }
          }
        } else if (sq8Data && sq8Scales) {
          if (validNorm) {
            let absMax = 0;
            for (let d = 0; d < dim; d++) {
              const u = vec[d] * invNorm;
              unitScratch[d] = u;
              const a = Math.abs(u);
              if (a > absMax) absMax = a;
            }
            if (!Number.isFinite(absMax) || absMax === 0) {
              sq8Scales[packedCount] = 0;
            } else {
              const scale = absMax / 127;
              const invScale = 127 / absMax;
              sq8Scales[packedCount] = scale;
              for (let d = 0; d < dim; d++) {
                const q = Math.round(unitScratch[d] * invScale);
                sq8Data[offset + d] = Math.min(127, Math.max(-127, q));
              }
            }
          } else {
            sq8Scales[packedCount] = 0;
          }
        }

        turnIds[packedCount] = Number(row.turn_id);
        packedCount += 1;
      }

      if (packedCount === 0) {
        this.state = { kind: "empty" };
      } else if (!useSq8 && fp32Data) {
        this.state = { kind: "fp32", dim, count: packedCount, turnIds, data: fp32Data };
      } else if (sq8Data && sq8Scales) {
        this.state = { kind: "sq8", dim, count: packedCount, turnIds, data: sq8Data, scales: sq8Scales };
      }

      this.loaded = true;
      this.loadedDataVersion = dataVersion;
      this.loadedEpoch = currentEpoch;
    } catch (err) {
      try {
        db.exec("ROLLBACK TO SAVEPOINT vec_load;");
      } catch {}
      throw err;
    } finally {
      try {
        db.exec("RELEASE SAVEPOINT vec_load;");
      } catch {}
    }
  }

  search(
    db: DatabaseSync,
    currentEpoch: number,
    queryVector: Float32Array,
    limit: number,
    allowedTurnIds: ReadonlySet<number> | null = null,
  ): VectorIndexHit[] {
    const k = Number.isFinite(limit) ? Math.floor(limit) : 0;
    if (k <= 0) return [];
    if (allowedTurnIds !== null && allowedTurnIds.size === 0) return [];

    if (!this.isFresh(db, currentEpoch)) {
      this.load(db, currentEpoch);
    }

    const state = this.state;
    if (state.kind === "empty") {
      return [];
    }

    if (queryVector.length !== state.dim) {
      throw new RangeError(`Query vector dimension ${queryVector.length} does not match index dimension ${state.dim}`);
    }

    const q = normalizeUnitVector(queryVector);
    const effectiveK =
      allowedTurnIds !== null ? Math.min(k, allowedTurnIds.size, state.count) : Math.min(k, state.count);
    const heapTurnIds = new Float64Array(effectiveK);
    const heapScores = new Float64Array(effectiveK);
    let heapSize = 0;

    const pushHeap = (turnId: number, score: number): void => {
      if (heapSize < effectiveK) {
        let idx = heapSize;
        heapSize += 1;
        heapTurnIds[idx] = turnId;
        heapScores[idx] = score;
        while (idx > 0) {
          const parent = (idx - 1) >> 1;
          if (heapScores[parent] <= heapScores[idx]) break;
          const tmpId = heapTurnIds[parent];
          const tmpScore = heapScores[parent];
          heapTurnIds[parent] = heapTurnIds[idx];
          heapScores[parent] = heapScores[idx];
          heapTurnIds[idx] = tmpId;
          heapScores[idx] = tmpScore;
          idx = parent;
        }
      } else if (score > heapScores[0]) {
        heapTurnIds[0] = turnId;
        heapScores[0] = score;
        let idx = 0;
        while (true) {
          const left = (idx << 1) + 1;
          if (left >= heapSize) break;
          const right = left + 1;
          let smallest = left;
          if (right < heapSize && heapScores[right] < heapScores[left]) {
            smallest = right;
          }
          if (heapScores[idx] <= heapScores[smallest]) break;
          const tmpId = heapTurnIds[idx];
          const tmpScore = heapScores[idx];
          heapTurnIds[idx] = heapTurnIds[smallest];
          heapScores[idx] = heapScores[smallest];
          heapTurnIds[smallest] = tmpId;
          heapScores[smallest] = tmpScore;
          idx = smallest;
        }
      }
    };

    const { dim, count, turnIds } = state;
    const unrollEnd = dim - (dim % 4);

    if (state.kind === "fp32") {
      const { data } = state;
      for (let i = 0; i < count; i++) {
        const turnId = turnIds[i];
        if (allowedTurnIds !== null && !allowedTurnIds.has(turnId)) continue;
        const base = i * dim;
        let dot = 0;
        let d = 0;
        for (; d < unrollEnd; d += 4) {
          dot +=
            q[d] * data[base + d] +
            q[d + 1] * data[base + d + 1] +
            q[d + 2] * data[base + d + 2] +
            q[d + 3] * data[base + d + 3];
        }
        for (; d < dim; d++) {
          dot += q[d] * data[base + d];
        }
        const score = Number.isFinite(dot) ? dot : 0;
        pushHeap(turnId, score);
      }
    } else {
      const { data, scales } = state;
      for (let i = 0; i < count; i++) {
        const turnId = turnIds[i];
        if (allowedTurnIds !== null && !allowedTurnIds.has(turnId)) continue;
        const scale = scales[i];
        let score = 0;
        if (scale !== 0) {
          const base = i * dim;
          let dot = 0;
          let d = 0;
          for (; d < unrollEnd; d += 4) {
            dot +=
              q[d] * data[base + d] +
              q[d + 1] * data[base + d + 1] +
              q[d + 2] * data[base + d + 2] +
              q[d + 3] * data[base + d + 3];
          }
          for (; d < dim; d++) {
            dot += q[d] * data[base + d];
          }
          const scaledDot = dot * scale;
          score = Number.isFinite(scaledDot) ? scaledDot : 0;
        }
        pushHeap(turnId, score);
      }
    }

    const hits: VectorIndexHit[] = new Array(heapSize);
    for (let i = 0; i < heapSize; i++) {
      hits[i] = { turnId: heapTurnIds[i], similarity: heapScores[i] };
    }
    hits.sort((a, b) => b.similarity - a.similarity || a.turnId - b.turnId);
    return hits;
  }
}
