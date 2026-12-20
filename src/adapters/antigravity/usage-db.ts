import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionData } from "../types.js";

export interface AntigravityStepUsage {
  modelEnum?: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextTokens: number;
  thinkingTokens: number;
  outputTokens: number;
  messageId?: string;
}

interface RawUsageFields {
  modelEnum?: number;
  inputTokens?: number;
  rawCombinedOutput?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
  messageId?: string;
  thinkingTokens?: number;
  responseOutputTokens?: number;
}

const MAX_VARINT_BYTES = 10;

function readVarint(buf: Uint8Array, offset: number, end: number): { value: bigint; nextOffset: number } | null {
  let value = 0n;
  let shift = 0n;
  let pos = offset;

  for (let i = 0; i < MAX_VARINT_BYTES; i++) {
    if (pos >= end) {
      return null;
    }
    const byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: pos };
    }
    shift += 7n;
  }

  // More than 10 bytes: malformed varint
  return null;
}

function readTag(
  buf: Uint8Array,
  offset: number,
  end: number,
): { fieldNumber: number; wireType: number; nextOffset: number } | null {
  const varint = readVarint(buf, offset, end);
  if (!varint) return null;
  const tag = varint.value;
  if (tag < 0n) return null;
  const wireType = Number(tag & 0x7n);
  const fieldNumberBig = tag >> 3n;
  if (fieldNumberBig <= 0n || fieldNumberBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return { fieldNumber: Number(fieldNumberBig), wireType, nextOffset: varint.nextOffset };
}

function readLengthDelimited(
  buf: Uint8Array,
  offset: number,
  end: number,
): { start: number; subEnd: number; nextOffset: number } | null {
  const lenRes = readVarint(buf, offset, end);
  if (!lenRes) return null;
  const remaining = end - lenRes.nextOffset;
  if (lenRes.value < 0n || lenRes.value > BigInt(remaining)) {
    return null;
  }
  const len = Number(lenRes.value);
  const start = lenRes.nextOffset;
  const subEnd = start + len;
  return { start, subEnd, nextOffset: subEnd };
}

function skipField(buf: Uint8Array, offset: number, end: number, wireType: number): number | null {
  switch (wireType) {
    case 0: {
      const v = readVarint(buf, offset, end);
      return v ? v.nextOffset : null;
    }
    case 1: {
      return offset + 8 <= end ? offset + 8 : null;
    }
    case 2: {
      const ld = readLengthDelimited(buf, offset, end);
      return ld ? ld.nextOffset : null;
    }
    case 5: {
      return offset + 4 <= end ? offset + 4 : null;
    }
    default: {
      // Unknown / unsupported wire types (3, 4, 6, 7)
      return null;
    }
  }
}

function toSafeCount(value: bigint): number | null {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(value);
}

function finalizeUsage(raw: RawUsageFields): AntigravityStepUsage {
  const inputTokens = raw.inputTokens ?? 0;
  const cacheReadTokens = raw.cacheReadTokens ?? 0;
  const cacheWriteTokens = raw.cacheWriteTokens ?? 0;
  const thinkingTokens = raw.thinkingTokens ?? 0;
  const outputTokens =
    raw.responseOutputTokens !== undefined
      ? raw.responseOutputTokens
      : Math.max(0, (raw.rawCombinedOutput ?? 0) - thinkingTokens);
  const contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens;

  return {
    modelEnum: raw.modelEnum,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    contextTokens,
    thinkingTokens,
    outputTokens,
    messageId: raw.messageId,
  };
}

/**
 * Decodes a Protobuf `Usage` submessage from `buf[start..end)`.
 * Returns `null` on any wire-format or bounds violation.
 */
export function decodeUsageSubmessage(buf: Uint8Array, start = 0, end = buf.byteLength): AntigravityStepUsage | null {
  let offset = start;
  const raw: RawUsageFields = {};
  let hasAnyUsageField = false;

  while (offset < end) {
    const tag = readTag(buf, offset, end);
    if (!tag) return null;
    offset = tag.nextOffset;

    if (tag.wireType === 0) {
      const v = readVarint(buf, offset, end);
      if (!v) return null;
      offset = v.nextOffset;
      const count = toSafeCount(v.value);
      if (count === null) return null;

      switch (tag.fieldNumber) {
        case 1:
          raw.modelEnum = count;
          hasAnyUsageField = true;
          break;
        case 2:
          raw.inputTokens = count;
          hasAnyUsageField = true;
          break;
        case 3:
          raw.rawCombinedOutput = count;
          hasAnyUsageField = true;
          break;
        case 4:
          raw.cacheWriteTokens = count;
          hasAnyUsageField = true;
          break;
        case 5:
          raw.cacheReadTokens = count;
          hasAnyUsageField = true;
          break;
        case 9:
          raw.thinkingTokens = count;
          hasAnyUsageField = true;
          break;
        case 10:
          raw.responseOutputTokens = count;
          hasAnyUsageField = true;
          break;
        default:
          break;
      }
    } else if (tag.wireType === 2) {
      const ld = readLengthDelimited(buf, offset, end);
      if (!ld) return null;
      offset = ld.nextOffset;

      if (tag.fieldNumber === 7) {
        raw.messageId = Buffer.from(buf.buffer, buf.byteOffset + ld.start, ld.subEnd - ld.start).toString("utf8");
        hasAnyUsageField = true;
      }
    } else {
      const next = skipField(buf, offset, end, tag.wireType);
      if (next === null) return null;
      offset = next;
    }
  }

  return hasAnyUsageField ? finalizeUsage(raw) : null;
}

/**
 * Decodes `steps.metadata` blob, reading field `9` (length-delimited `Usage` submessage).
 * Returns `null` if field 9 is absent or any bounds/wire violation occurs.
 */
export function decodeStepsMetadata(blob: Uint8Array): AntigravityStepUsage | null {
  let offset = 0;
  const end = blob.byteLength;
  let usage: AntigravityStepUsage | null = null;

  while (offset < end) {
    const tag = readTag(blob, offset, end);
    if (!tag) return null;
    offset = tag.nextOffset;

    if (tag.fieldNumber === 9 && tag.wireType === 2) {
      const ld = readLengthDelimited(blob, offset, end);
      if (!ld) return null;
      offset = ld.nextOffset;
      const decoded = decodeUsageSubmessage(blob, ld.start, ld.subEnd);
      if (!decoded) return null;
      usage = decoded;
    } else {
      const next = skipField(blob, offset, end, tag.wireType);
      if (next === null) return null;
      offset = next;
    }
  }

  return usage;
}

function decodeGenMetadataInnerUsage(blob: Uint8Array, start: number, end: number): AntigravityStepUsage | null {
  let offset = start;
  let usage: AntigravityStepUsage | null = null;

  while (offset < end) {
    const tag = readTag(blob, offset, end);
    if (!tag) return null;
    offset = tag.nextOffset;

    if (tag.fieldNumber === 4 && tag.wireType === 2) {
      const ld = readLengthDelimited(blob, offset, end);
      if (!ld) return null;
      offset = ld.nextOffset;
      const decoded = decodeUsageSubmessage(blob, ld.start, ld.subEnd);
      if (!decoded) return null;
      usage = decoded;
    } else {
      const next = skipField(blob, offset, end, tag.wireType);
      if (next === null) return null;
      offset = next;
    }
  }

  return usage;
}

/**
 * Decodes `gen_metadata.data` blob:
 * - field `2` (varint or packed varints): `stepIndices`
 * - field `1` (wire type 2) -> field `4` (wire type 2): `Usage` submessage
 */
export function decodeGenMetadata(blob: Uint8Array): { stepIndices: number[]; usage: AntigravityStepUsage } | null {
  let offset = 0;
  const end = blob.byteLength;
  const stepIndices: number[] = [];
  let usage: AntigravityStepUsage | null = null;

  while (offset < end) {
    const tag = readTag(blob, offset, end);
    if (!tag) return null;
    offset = tag.nextOffset;

    if (tag.fieldNumber === 2 && tag.wireType === 0) {
      const v = readVarint(blob, offset, end);
      if (!v) return null;
      offset = v.nextOffset;
      const idx = toSafeCount(v.value);
      if (idx === null) return null;
      stepIndices.push(idx);
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      const ld = readLengthDelimited(blob, offset, end);
      if (!ld) return null;
      offset = ld.nextOffset;
      let packedOffset = ld.start;
      while (packedOffset < ld.subEnd) {
        const v = readVarint(blob, packedOffset, ld.subEnd);
        if (!v) return null;
        packedOffset = v.nextOffset;
        const idx = toSafeCount(v.value);
        if (idx === null) return null;
        stepIndices.push(idx);
      }
    } else if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const ld = readLengthDelimited(blob, offset, end);
      if (!ld) return null;
      offset = ld.nextOffset;
      const decoded = decodeGenMetadataInnerUsage(blob, ld.start, ld.subEnd);
      if (decoded) {
        usage = decoded;
      }
    } else {
      const next = skipField(blob, offset, end, tag.wireType);
      if (next === null) return null;
      offset = next;
    }
  }

  if (stepIndices.length === 0 || !usage) {
    return null;
  }

  return { stepIndices, usage };
}

function resolveContainedDbPath(baseDir: string, cleanId: string): string | null {
  if (!cleanId) return null;
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, `${cleanId}.db`);
  const rel = path.relative(base, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

/**
 * Reads exact server-side token usage read-only from Antigravity's `conversations/<id>.db`.
 * Deduplicates shared `messageId` entries across steps and returns an empty map on any error.
 */
export function readAntigravityUsageDb(
  sessionId: string,
  options?: { conversationsDir?: string },
): Map<number, AntigravityStepUsage> {
  const result = new Map<number, AntigravityStepUsage>();
  const cleanId = String(sessionId ?? "")
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!cleanId) return result;

  const candidateDirs =
    options?.conversationsDir !== undefined
      ? [options.conversationsDir]
      : [
          path.join(os.homedir(), ".gemini", "antigravity", "conversations"),
          path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations"),
        ];

  let dbPath: string | null = null;
  for (const dir of candidateDirs) {
    const resolved = resolveContainedDbPath(dir, cleanId);
    if (resolved && fs.existsSync(resolved)) {
      dbPath = resolved;
      break;
    }
  }

  if (!dbPath) {
    return result;
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 3000;");

    const seenMessageIds = new Set<string>();

    // Primary: steps.metadata (field 9 Usage submessage)
    try {
      const stepRows = db
        .prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC")
        .all() as Array<{
        idx: number | bigint;
        metadata: unknown;
      }>;

      for (const row of stepRows) {
        const blob = toUint8Array(row.metadata);
        if (!blob) continue;
        const usage = decodeStepsMetadata(blob);
        if (!usage) continue;
        if (usage.messageId) {
          if (seenMessageIds.has(usage.messageId)) {
            continue;
          }
          seenMessageIds.add(usage.messageId);
        }
        const stepIdx = Number(row.idx);
        if (Number.isFinite(stepIdx)) {
          result.set(stepIdx, usage);
        }
      }
    } catch {
      // Missing or unreadable `steps` table: still attempt `gen_metadata`
    }

    // Supplement: gen_metadata.data (field 2 stepIndices -> stepIndices[0], field 1 -> field 4 Usage)
    try {
      const genRows = db
        .prepare("SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC")
        .all() as Array<{
        idx: number | bigint;
        data: unknown;
      }>;

      for (const row of genRows) {
        const blob = toUint8Array(row.data);
        if (!blob) continue;
        const decoded = decodeGenMetadata(blob);
        if (!decoded) continue;
        const targetStepIdx = decoded.stepIndices[0];
        if (!Number.isFinite(targetStepIdx) || result.has(targetStepIdx)) {
          continue;
        }
        if (decoded.usage.messageId) {
          if (seenMessageIds.has(decoded.usage.messageId)) {
            continue;
          }
          seenMessageIds.add(decoded.usage.messageId);
        }
        result.set(targetStepIdx, decoded.usage);
      }
    } catch {
      // Missing or unreadable `gen_metadata` table: return whatever was decoded
    }
  } catch {
    return new Map<number, AntigravityStepUsage>();
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors on read-only fallback
      }
    }
  }

  return result;
}

/**
 * Attaches exact server-side token usage to active session steps (at most once per stepIndex)
 * and recomputes turn/session token totals without double-counting.
 */
export function applyExactUsageToSession(session: SessionData, usageByStep: Map<number, AntigravityStepUsage>): void {
  if (!usageByStep || usageByStep.size === 0 || !Array.isArray(session.turns)) {
    return;
  }

  const attachedStepIndices = new Set<number>();

  for (const turn of session.turns) {
    const steps = turn.steps;
    if (!Array.isArray(steps) || steps.length === 0) continue;

    // First pass: attach to active agent steps (preferred over pending execution steps sharing stepIndex)
    for (const step of steps) {
      if (step.isUndone || step.category !== "agent") continue;
      if (attachedStepIndices.has(step.stepIndex)) continue;
      const usage = usageByStep.get(step.stepIndex);
      if (!usage) continue;

      step.inputTokens = usage.inputTokens;
      step.cacheReadTokens = usage.cacheReadTokens;
      step.cacheWriteTokens = usage.cacheWriteTokens;
      step.contextTokens = usage.contextTokens;
      step.thinkingTokens = usage.thinkingTokens;
      step.outputTokens = usage.outputTokens;
      step.tokenSource = "exact";
      attachedStepIndices.add(step.stepIndex);
    }

    // Second pass: attach to remaining active steps whose stepIndex has exact usage not yet attached
    for (const step of steps) {
      if (step.isUndone) continue;
      if (attachedStepIndices.has(step.stepIndex)) continue;
      const usage = usageByStep.get(step.stepIndex);
      if (!usage) continue;

      step.inputTokens = usage.inputTokens;
      step.cacheReadTokens = usage.cacheReadTokens;
      step.cacheWriteTokens = usage.cacheWriteTokens;
      step.contextTokens = usage.contextTokens;
      step.thinkingTokens = usage.thinkingTokens;
      step.outputTokens = usage.outputTokens;
      step.tokenSource = "exact";
      attachedStepIndices.add(step.stepIndex);
    }

    // Recompute turn totals from exact steps when any active step in this turn is exact
    const exactSteps = steps.filter((s) => !s.isUndone && s.tokenSource === "exact");
    if (exactSteps.length > 0) {
      turn.inputTokens = exactSteps.reduce((sum, s) => sum + (s.inputTokens ?? 0), 0);
      turn.outputTokens = exactSteps.reduce((sum, s) => sum + (s.outputTokens ?? 0), 0);
      turn.thinkingTokens = exactSteps.reduce((sum, s) => sum + (s.thinkingTokens ?? 0), 0);
    }
  }

  const activeTurns = session.turns.filter((t) => !t.isUndone);
  session.totalTokens = activeTurns.reduce(
    (sum, t) => sum + (t.inputTokens ?? 0) + (t.outputTokens ?? 0) + (t.thinkingTokens ?? 0),
    0,
  );
}
