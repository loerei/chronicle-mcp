# Shared Data Contract and Serialization Invariants

Audits cross-tier persistence contracts, schema version registers, storage-type precision, non-destructive enum evolution, and multi-medium namespace isolation.

## Domain Audit Checklist

- [ ] **Monotonic Integer Versioning**: Confirm every persistent store declares an explicit monotonic integer version register (`user_version`, `schema_version`) incremented deterministically by migration runners.
- [ ] **Postel's Law Demarcation**: Enforce permissive ingress coercion only on external or legacy $V_1$ boundaries; persisted internal storage records MUST enforce strict typed contracts.
- [ ] **Precision-Preserving Storage Types**: Verify financial, cryptographic, and high-precision numeric columns/fields are persisted as exact integer minor units (`BIGINT` cents/micros) or fixed-precision decimal/string types (`NUMERIC`/`DECIMAL`), never IEEE 754 floats (`FLOAT`/`DOUBLE`/`REAL`). *(In-memory arithmetic precision is audited by `Logic`.)*
- [ ] **Non-Destructive Enum Evolution**: Confirm persisted enum alterations append new variants without re-ordering existing integer discriminants or narrowing persisted string unions without a data migration.
- [ ] **Bidirectional Lineage Contract**: Ensure schema additions do not mutate, rename, or overwrite fields owned by `Upstream` Directive Artifacts without explicit merge or migration semantics.
- [ ] **Multi-Tier Storage Namespace Isolation**: In multi-process systems (e.g., Electron, Local-First PWA), verify each independent storage medium (embedded DB, browser `localStorage`/`IndexedDB`, file cache) maintains its own distinctly namespaced version register and migration runner rather than assuming a backend DB version governs client storage.

## Concrete Anti-Patterns

### Anti-Pattern 1: Floating-Point Persistence of Monetary Values

```typescript
// BAD: Persisting currency as IEEE 754 float introduces binary rounding drift in storage and queries.
export interface AccountRecordBad {
  accountId: string;
  balance: number; // e.g. 19.99 stored as 19.989999999999998
}

// GOOD: Persist monetary amounts in exact integer minor units alongside explicit ISO currency code.
export interface AccountRecordSafe {
  accountId: string;
  balanceCents: bigint; // Exact integer representation in storage
  currency: string;
}
```

## Failure Modes & Mitigations

| Failure Mode | Root Cause | Mitigation |
| :--- | :--- | :--- |
| **Storage Precision Erosion** | Persisting monetary or high-precision values in IEEE 754 float columns/JSON numbers causes silent rounding drift. | Store amounts as integer minor units (`BIGINT` / `bigint`) or exact `DECIMAL`/string types. |
| **Upstream Field Collisions** | Downstream migration renames or alters an inherited column/field owned by an upstream DA. | Cross-reference `Upstream` lineage declarations and preserve or migrate inherited contracts explicitly. |
| **Client/Server Schema Version Drift** | App relies on backend DB schema version to gate local cache or `localStorage` upgrades. | Maintain an independent version register and startup migration runner per storage medium. |
