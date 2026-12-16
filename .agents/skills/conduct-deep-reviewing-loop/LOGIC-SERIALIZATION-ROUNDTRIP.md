# Serialization, Parsing, and Bidirectional Round-Trip Invariants

Audits read-write symmetry, dual-representation synchronization, wire-type fidelity, path addressing, and multi-frame cursor invariants in parsers, serializers, format-preserving editors, and bidirectional mappers.

## Domain Audit Checklist

### 1. Read-Write & Partial-Update Symmetry
- [ ] **Branch-Complete Write-Back**: Verify every structural branch exposed on read or projection (canonical schemas, dynamic/fallback roots, nested collections, multi-frame or multi-record streams) has a symmetrical write-back/serialization path. Reject one-way projections where mutating a fallback or multi-record branch silently no-ops on re-serialization.
- [ ] **Lossless Preservation of Unmodified Siblings**: In format-preserving editors, surgical patchers, or partial-update serializers (CST/AST transforms, config editors preserving comments/order, binary record patchers, protocols with unknown fields), confirm updating one field never drops untouched sibling records, unknown fields, comments, or ordering.

### 2. Dual-Representation & Type-Tag Fidelity
- [ ] **Exhaustive Container Recursion**: When synchronizing edits from a simplified view (plain DTO, JSON, form state) back into a richer backing graph (typed AST/CST, binary object tree, `Map`, tagged `Struct`/`Record`, `Array`), verify recursive synchronization covers every container type projected during read. Reject loops that recurse only into a subset of containers and let unhandled containers fall through to scalar overwrite (destroying class/struct tags or container semantics).
- [ ] **Scalar, Key & Metadata Type Preservation**: Confirm value updates preserve underlying wire/schema types rather than coercing them on re-encode (e.g., integer-valued float `1.0` collapsing to integer `1`, typed integer/symbol map keys collapsing to string keys, or symbol-keyed fields duplicating as string properties).

### 3. Unambiguous Path Addressing
- [ ] **Delimiter-Safe Flattened Paths**: When flattening nested maps/objects into delimited string paths (dot-paths, slash-paths, CLI/config keys) and resolving edits back into nested structures, require delimiter escaping or structured segment arrays whenever source keys may contain the delimiter character. Reject raw `key.split(sep)` lookups on unescaped keys.

### 4. Multi-Frame Cursor & Loop-Termination Invariants
- [ ] **Post-Loop Terminator Verification**: Loops scanning length-prefixed, sentinel-terminated, or table-driven frames MUST verify an explicit completion invariant after loop exit (e.g., `terminatorOffset !== null`) rather than treating EOF on a record boundary as a valid terminator, and MUST guard sentinel checks before reading trailing header fields.
- [ ] **Deterministic Multi-Frame Cursor Advancement**: Concatenated multi-frame or multi-record streams MUST advance cursors symmetrically across read and write paths without silently stopping after the first frame or desynchronizing frame counts.

## Concrete Anti-Patterns

### Anti-Pattern 1: One-Way Fallback Projection & Incomplete Container Sync

```typescript
// BAD: decode() projects multi-record streams and TaggedRecord nodes into plain DTOs,
// but encode() only syncs single-record roots and plain Map/Array containers.
// Mutating a multi-record stream no-ops; mutating a TaggedRecord overwrites it with a plain object.
function encodeBad(dto: Record<string, unknown>, backing: { frames: unknown[] }) {
  if (backing.frames.length === 1 && backing.frames[0] instanceof Map) {
    syncMapShallow(backing.frames[0], dto);
  }
  return serializeFrames(backing.frames);
}

// GOOD: Symmetrically sync all projected frames and every container type in-place
function syncContainer(target: unknown, nextVal: unknown): boolean {
  if (target instanceof Map && isPlainRecord(nextVal)) {
    syncMapRecursive(target, nextVal);
    return true;
  }
  if (target instanceof TaggedRecord && isPlainRecord(nextVal)) {
    syncTaggedRecordRecursive(target, nextVal); // Preserves tag/class & symbol/typed keys
    return true;
  }
  if (Array.isArray(target) && Array.isArray(nextVal)) {
    syncArrayRecursive(target, nextVal);
    return true;
  }
  return false;
}
```

### Anti-Pattern 2: Unverified Loop Terminator & Unescaped Delimiter Split

```typescript
// BAD 1: EOF on an entry boundary leaves tableEnd unset (coerced/ignored) instead of rejecting truncation.
// BAD 2: Splitting flattened keys by '.' fails whenever an underlying map key contains '.'.
function readTableBad(buf: DataView): number {
  let tableEnd = 0;
  for (let pos = 0; pos + 16 <= buf.byteLength; ) {
    const offset = buf.getUint32(pos, true);
    if (offset === 0) { tableEnd = pos + 4; break; }
    pos += 16;
  }
  return tableEnd; // Returns 0 silently on truncated table without terminator!
}

// GOOD: Check terminator width before trailing fields and assert terminator was actually reached
function readTableSafe(buf: DataView): number {
  let tableEnd: number | null = null;
  for (let pos = 0; pos + 4 <= buf.byteLength; ) {
    const offset = buf.getUint32(pos, true);
    if (offset === 0) {
      tableEnd = pos + 4;
      break;
    }
    if (pos + 16 > buf.byteLength) throw new Error("Truncated table entry header");
    pos += 16;
  }
  if (tableEnd === null) throw new Error("Truncated table: missing zero terminator");
  return tableEnd;
}
```

## Failure Modes & Mitigations

| Failure Mode | Root Cause | Mitigation |
| :--- | :--- | :--- |
| **Silent No-Op on Fallback / Multi-Frame Edit** | Read path projects multi-frame or fallback structures into a DTO, but write path only handles single-frame or canonical schemas. | Enforce 1-to-1 write-back symmetry across every branch emitted by read/projection. |
| **Wire Type / Tag Corruption on Round-Trip** | DTO-to-AST sync omits a container type (`Struct`/tagged record) or coerces numeric/key wrappers to JS primitives. | Recurse through all projected container kinds and preserve original key/scalar wrapper types unless changed. |
| **Broken Edits on Keys Containing Delimiters** | Path flattener joins keys with `.` without escaping while update resolver calls `key.split(".")`. | Escape delimiters deterministically (e.g., JSON Pointer `~0`/`~1`) or pass structured segment arrays. |
| **Truncated Frame / Table Accepted as Valid** | Scanner exits loop at EOF without checking whether the required terminator sentinel was observed, or over-reads past a short terminator. | Check sentinel before reading trailing header bytes and throw if `terminatorOffset === null` post-loop. |
