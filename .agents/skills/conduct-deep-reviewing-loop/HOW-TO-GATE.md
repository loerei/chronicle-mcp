# Critical Gate Guide

Instructions for Layer 2 Critical Gate (`review_host`) to evaluate, filter, and gate Layer 3 Reviewer feedback before mutating Directive Artifacts (DA).

## 1. Core Evaluation Principles

1. **Evidence over Assertion**: Reject findings lacking concrete line/section citations, verified codebase symbol proof, or sandbox verification.
2. **Zero Sycophancy**: Reject speculative or over-engineered demands lacking concrete necessity.
3. **Scope Boundary Protection**: Reject unrequested features, premature refactorings, or speculative abstractions outside user criteria. *Protected Structural Exceptions (MUST accept)*: End-to-End Parameter Seams (`options`/`AbortSignal` injection), Orthogonal Governance Decoupling, Placement Altitude (`src/utils/`), Scale Invariance, and Secret-Based Module Separation (when semantically proven to separate mixed concerns/disjoint state or I/O, extract a general-purpose mechanism, isolate failure domains, or establish a testable seam — NEVER for raw LOC/nesting/LCOM4/complexity metrics alone, and reject splits that leak a shared secret, add a shallow wrapper, or fragment pure stateless utilities).
4. **Clean Integration**: Convert accepted findings into native specification requirements without meta-tags or reviewer references, pairing verified code/schema/signature fixes with atomic testable Acceptance Criteria.
5. **Ground-Truth & Brownfield Compatibility**: Under `BROWNFIELD`, reject findings that introduce breaking contract, default-value, active-test, or `initial intended UXUI`/DOM/CSS divergences unless marked `INTENTIONALLY_CHANGED`. Bug/tech-debt fixes on preserved components are valid ONLY when converging closer to `initial intended UXUI`, never drifting from it.
6. **Dependency Lineage Protection**:
   - **ACCEPT**: Target DA contradicts an `Upstream` DA contract (*Spec Drift*) or duplicates `Upstream` scope (*Spec Bloat*).
   - **GATE FOR REMOVAL**: Reviewer flags missing files/symbols scheduled in an `Upstream` (`Unimplemented`) DA (*False-Positive Upstream Unreadiness*) or demands coupling to future `Downstream` epics (*Premature Downstream Coupling*).
7. **Reviewer-Driven Refinement (Strict Host Suggestion Ban)**: When a valid defect has ungrounded code, non-existent APIs, missing `Proof` (`Evidence` or `Placement & Impact`), asymmetric boundaries, cross-section contradictions, or intra-tier conflict, Host MUST NOT rewrite snippets or invent counterparts in `<Role>_Gated_Issues.md`; gate the reviewer to refine, prove, or remove it.
8. **Miss-Probability Gate (Headless AI Implementer Baseline)**: Assume a headless AI implementer writes production code and tests strictly from ticket Acceptance Criteria in CI without manual GUI inspection or unprompted exploratory tests. Accept as blocking ONLY defects that (a) would be silently missed in CI (wrong results, numerical drift, races, self-fulfilling tests), or (b) fail visibly without a mechanically obvious generalized fix. Gate obvious compiler/syntax/assertion trivia to Suggestion or removal (`Obvious Implementation Signal`).
9. **Technical Impasse Verification (`STATUS: INFEASIBLE`)**: Verify `Infeasibility Proof` against hard platform/sandbox/protocol/mathematical bounds. Gate speculative refusals resolvable by a standard seam/config (`Ungrounded Infeasibility Claim`). If verified, halt immediately with `PLAN_INFEASIBLE` and zero DA mutations.

---

## 2. Regime, Archetype & Boundary Enforcement

Apply these rules strictly against `<review_dir>/Context.md`:

- **Ingress vs. Core Fail-Fast (`Strict Ingress` vs. `Postel's Law`)**: ACCEPT strict schema parsing ("Parse, Don't Validate") and fail-fast rejection on untrusted security/structural ingress (`Security`, `Architect`) and internal core paths (banning internal `?? default`, heuristic property sniffing `if ('x' in obj)`, and downstream callee masking). Apply Postel's Law ONLY to backward-compatible brownfield format decoders / legacy non-critical fields with active tests; gate strict-exception demands that break existing brownfield compatibility without `INTENTIONALLY_CHANGED` (`Spec-Induced Regression`).
- **Repo Config Modernization ($S \to B$) vs. Persisted User State ($V_1 \to V_2$)**: For **repo-checked-in configs and test fixtures**, reject dual-format loaders, compatibility shims, and permissive `.passthrough()`/`extra='allow'` schemas; require prerequisite structural modernization ($S$) before feature work ($B$). For **persisted user/client state outside the repo** (`localStorage`, `%APPDATA%`/`~/.config`, local DBs from prior versions), treat boot loading as an external $V_1$ ingress boundary requiring an explicit $V_1 \to V_2$ startup migration runner or default-preserving ingress parser.
- **Operational Continuity (`Context.md`)**:
  - `CONTINUOUS_OPERATION` *(default)*: Enforce vertical UI-to-DB slicing, zero-downtime $N$/$N+1$ rollout, expand-contract DDL, and operational readiness at every ticket.
  - `NON_CONTINUOUS_OPERATION` (`!NC`): Gate vertical slicing demands on early horizontal milestones and gate adding/expanding temporary cross-ticket bridges, shims, or 24/7 dual-write adapters (`False-Positive Continuous Phasing Demand`); ACCEPT findings removing pre-existing temporary bridges in favor of direct cutover. Enforce sequential $V_1 \to V_2$ migration scripts (single-step atomic cutover DDL permitted), headless atomic tests + passing build/typecheck per ticket, and terminal cutover with bootable verification (including real-runtime render, CSP/protocol, and computed-style smoke checks on UI epics) + legacy decommissioning.
  - `NON_CONTINUOUS_INTERMEDIATE` (`!NC0`/`!NCI`): Enforce headless contract/typecheck verification and downstream handoff integrity only; gate app bootability, GUI rendering, or migration runner demands (`False-Positive Intermediate Boot Demand`).
- **Plan Decomposition**: ACCEPT `DECOMPOSE_PLAN_TO_PRD_AND_TICKETS` when a single-file plan bundles 2+ discrete deliverables needing sequential verification gates; gate decomposing a single cohesive deliverable verifiable in one test run (`False-Positive Plan Decomposition`).
- **Application vs. Library/SDK**: For Libraries/SDKs/shared packages, ACCEPT `sideEffects: false`, explicit `"exports"`, `peerDependencies` singleton isolation, Bring-Your-Own-Logger (`NoOpLogger`), API-only OpenTelemetry (`@opentelemetry/api`), `.dispose()`/`AbortSignal` cleanup, and programmatic `SdkError` codes. Gate demands for `SIGTERM`/`SIGINT`/`uncaughtException` handlers, `process.exit()`, `/healthz`, global `TracerProvider`, direct `stdout`/`stderr`/file logging, or implicit `process.env` reads (`False-Positive Application Rule on Library/SDK`).
- **UX/UI Regime, Form Factor & Precedence**:
  - `BROWNFIELD` Precedence: **(1) User/PRD Directive > (2) Existing Product Patterns & `initial intended UXUI` > (3) Guide Defaults** (emoji-to-SVG swaps, `CLS = 0` disabled placeholders, icon-button text labels, `--zIndex-*` rewrites apply only on `GREENFIELD` or where (1)–(2) are silent). Gate unrequested drift (`Spec-Induced Regression`).
  - `PRAGMATIC_PRODUCT_UX` *(default)*: Enforce 4-state completeness, `CLS = 0`, physical focus retention against `document.body` drops on modal/popover close, active list deletion, or focused async controls (`aria-disabled="true"` over `disabled`), immutable `key={id}`, and parent target filtering / `preventDefault()` over `stopPropagation()`. Gate WAI-ARIA roving `tabindex`, `aria-activedescendant`, arrow-key loops on standard clickable controls, or screen-reader-only ARIA ID graphs (`useId()` `aria-labelledby`/`aria-describedby`/`aria-live`) where focus does not drop (`False-Positive Enterprise WCAG Demand`).
  - `STRICT_ACCESSIBILITY_COMPLIANCE` (`!A11Y`/`!WCAG`): Enforce full WCAG 2.1 AA + WAI-ARIA APG composite widgets in addition to `PRAGMATIC_PRODUCT_UX`.
  - `DESKTOP_ONLY` vs. `CROSS_DEVICE_RESPONSIVE` (`!MOBILE`/`!RESPONSIVE`): Under `DESKTOP_ONLY`, enforce `min-width: 0`, modal `max-height` scroll containment, `scrollbar-gutter: stable`, and gate `<768px` breakpoints, $\ge 44\times 44\text{px}$ touch targets, touch/swipe affordances, hover-less fallbacks, `100dvh` workarounds, or `@container` multi-column scaling on fixed desktop dialogs (`False-Positive Mobile/Responsive Demand on Desktop App`).
- **Data Science & ML Regimes (`TOUCHES_DATA_SCIENCE`)**: Enforce fold-isolated preprocessing, split-matched CV (`GroupKFold`/`TimeSeriesSplit` + purge/embargo), entity `.shift(1)` causal lags, positional numpy alignment, tensor/numerical stability, and bundled preprocessor+weights. Enforce regime-specific rules strictly for declared `Objective Regime` / `Active Subsystems`: `CUSTOM_DL_AND_ONNX` (`model.eval()`/`torch.no_grad()`/best checkpoint, `dynamic_axes`, `onnx.checker`, train-serve preprocessing parity, `assert_allclose`, AMP/mask/grad-accum correctness), `PRODUCTION_DECISION_ML` (utility/cost thresholds, calibration, baselines, drift/OOD, causal levers), `COMPETITIVE_BENCHMARK` (nested-CV regularized OOF, metric-matched blending, prior-shift inversion), and `EDA_AND_REPORTING` (Facts vs. Hypotheses, denominators, upstream aggregation, finite RFC 8259 JSON). Gate cross-regime demands, blanket model bans violating no `DA Constraints`, or React/CSS findings inside `DataScience` (`Out-of-Regime ML Demand`).
- **Observability Archetypes (`TOUCHES_OBSERVABILITY`)**: Match declared `Primary Archetype` (`CLIENT_DESKTOP_NATIVE`, `INTERACTIVE_CLI_DEVUTIL`, `PIPELINE_ANALYTICAL_BATCH`, `CLIENT_FRONTEND_WEB`, `SERVER_SERVICE_API`, `LIBRARY_SDK_PACKAGE`, or constituent archetypes of `MULTI_TIER_HYBRID`):
  - `PIPELINE_ANALYTICAL_BATCH`: Enforce `stdout`/`stderr` stream hygiene, deterministic run/eval artifact schemas, POSIX exit codes, and step/epoch failure context; gate distributed tracing, `/healthz`, remote APM, Crashpad, consent dialogs, and TSDB metrics (`False-Positive Enterprise Telemetry Demand`).
  - `INTERACTIVE_CLI_DEVUTIL`: Enforce stream hygiene, unadorned `--json`, `-v`/`--debug`/`-q`, non-TTY fail-fast (`isatty`/`--yes`), cursor restoration, and `--dry-run`; gate remote APM and health probes.
  - `LIBRARY_SDK_PACKAGE`: Enforce Library/SDK telemetry rules above.
  - *All Archetypes*: Gate demands for logging inside idempotent best-effort `finally` cleanup or internal retry loops as `Implementation Trivia`.

---

## 3. Triage Decision Table

### 3A. ACCEPT (Stage for Step 7 DA Mutation)

| Category | Accept Criterion & Tier Impact |
| :--- | :--- |
| **Architecture, Lineage & WBS** | Structural/contract invalidation, `Spec Drift` / `Spec Bloat`, illegal boolean flag soup (non-trivial lifecycles), denormalized entity state ($\ge 10$ items), pathological hot-path collections ($>50$ items, `Array.shift()`), primitive obsession, ingress parsing violations, ticket DAG/slicing/cutover/decomposition defects (`DECOMPOSE_PLAN_TO_PRD_AND_TICKETS`). *Invalidate downstream tiers.* |
| **Readiness, Security, Migration & Testability** | Missing deps/lockfile/bundler/compiler/API readiness, authz/RLS/XSS/IPC/crypto/secret/parser-bound vulnerabilities, missing $V_1 \to V_2$ migration/ACID/rollback/lock safety, missing DI seams, tautological/drifting mocks, masked-response tests lacking side-effect + internal reason assertions, missing normalization or mutation round-trip tests, or dropped brownfield legacy test assertions. *Invalidate downstream tiers.* |
| **Logic, DataScience, Edgecase, Performance & Observability** | State/concurrency/serialization round-trip/precision defects, ML leakage/split/ONNX-parity/objective/EDA defects, boundary/OS/lock/cleanup/non-idempotent retry/unbounded `Promise.all` hazards, $O(N^2)$/N+1/sync-blocking/unbounded-cache/rolling-timeout defects, missing error `cause`/redaction (`[REDACTED]` for secrets; safe diagnostic fingerprints for correlatable non-secret PII/paths)/stream hygiene/flag governance (`TTL <= 30d post-rollout` + owner + removal condition + strategy seam). *(Invalidate downstream tiers for DataScience/structural impacts.)* |
| **UXUI Ergonomics & Front-End DX** | Missing 4-state/error-recovery, unmount focus drop to `document.body`, `key={index}`, `stopPropagation()`, `setTimeout` focus hacks, missing `min-width: 0`, or authorized vector SVG / canonical icon-label defects under Product-First Precedence. |
| **Technical Impasse** | Verified hard platform/sandbox/physical impossibility (Principle 9). *Escalate immediately to `PLAN_INFEASIBLE` with zero DA mutations.* |

### 3B. GATE FOR REFINEMENT (`<Role>_Gated_Issues.md`)

| Gating Label | Trigger & Required Reviewer Action |
| :--- | :--- |
| **Ungrounded Fix Proposal** | Cites non-existent APIs/tokens/CSS classes (without paired CSS + cascade verification), schedules files outside active runner/bundler globs, mocks unverified disk keys, prescribes magic-pixel geometry, omits UA-reset/SVG-size/`currentColor` checks on tag/glyph swaps, alters existing z-index tiers unchecked, hardcodes strings over active i18n, drops replaced-module fields/binders, forces root light tokens on dark surfaces, uses `disabled` on focused async controls, or omits valid `Proof` (`Evidence` / `Placement & Impact`). -> Demand grounded revision. |
| **Asymmetric Boundary Contract** | Modifies an internal boundary without updating paired callers, listeners, or shared types. -> Demand symmetrical endpoint updates. |
| **Cross-Section Contradiction** | Contradicts `Verification Plan` or sibling sections/tickets without synchronizing them. -> Demand cross-section alignment. |
| **Inter-Role Remediation Conflict** | Two reviewers in the active tier batch propose incompatible fixes for the same contract. -> Apply §4 Precedence; gate lower-precedence role. |
| **Ungrounded Infeasibility Claim** | Reports `STATUS: INFEASIBLE` without empirical proof when a standard seam resolves it. -> Demand `STATUS: REVISIONS NEEDED` fix, proof, or removal. |
| **Ad-Hoc Runtime Migration Bloat** | Solves schema evolution via runtime property sniffing, transient flags, or UI loaders. -> Demand isolated sequential $V_1 \to V_2$ startup runner staged as $S$. |
| **Invented Protocol Verdict** | Returns non-standard verdict (`STATUS: BLOCKED_*`) or demands spawning an external epic for local scaffolding. -> Demand standard `STATUS: REVISIONS NEEDED` + step $S$. |
| **Defensive Fallback Bloat (Internal Core)** | Adds cascading `?? default`, synthetic defaults, or property sniffing inside internal core logic. -> Demand boundary schema parsing at ingress + fail-fast core. |
| **Ambient Fault Masking / Silent Swallowing** | Proposes empty `catch {}`, dropped promises, or silent fallbacks concealing errors. -> Demand propagation or structured logging with `cause`. |
| **Ad-Hoc Runtime Flag Bloat** | Adds feature flag without archetype (`Ephemeral` vs `Permanent`), owner, relative TTL (`<= 30d post-rollout`) + removal condition, deletion criterion, or strategy seam. -> Demand complete governance spec. |
| **Hot-Path Telemetry Overhead** | Demands unguarded debug logs or per-iteration spans inside hot loops/streams. -> Demand `isDebugEnabled()` guard or batch amortization. |
| **Ad-Hoc Configuration & Runtime Shim Bloat** | Proposes dual-format loaders or `.passthrough()`/`extra='allow'` for repo configs/fixtures (distinct from user-state $V_1 \to V_2$ migration). -> Demand canonical schema + preparatory step $S$. |
| **Ad-Hoc Z-Index Escalation** | Prescribes arbitrary magic z-indices (`9999`) without elevation tokens/`isolation: isolate`, or alters verified brownfield stacking order. -> Demand tokenized/isolated or preserved stacking. |
| **Monolithic Acceptance Criteria Bloat** | Bundles multiple states, viewports, or branches into one untestable compound criterion. -> Demand atomic Given-When-Then / state-matrix split. |
| **Propagation Suppression** | Prescribes `stopPropagation()`/`stopImmediatePropagation()`, or `preventDefault()` on native checkboxes/radios/links/submit buttons. -> Demand parent target filtering (`event.target.closest(...)`) or `preventDefault()` on custom non-native buttons only. |
| **Post-Render Focus Hacks** | Prescribes `querySelector` / `setTimeout` focus restoration after list updates or modal close. -> Demand stable `key={id}` + synchronous ref handoff (plus roving `tabindex` only under `!A11Y`). |
| **Callee Masking / Downstream Patching** | Patches an internal leaf helper where an edge case manifests instead of tracing upstream. -> Demand validation at the highest viable ingress boundary. |

### 3C. GATE FOR REMOVAL / RECLASSIFICATION (`<Role>_Gated_Issues.md`)

| Gating Label | Trigger |
| :--- | :--- |
| **False-Positive Upstream Unreadiness** | Flags missing files/symbols assigned to an `Upstream` (`Unimplemented`) DA. |
| **Premature Downstream Coupling** | Demands implementing features/types belonging to a `Downstream` DA. |
| **Speculative Over-Engineering** | Demands unrequested features or premature abstractions outside Principle 3 Protected Exceptions. |
| **Speculative Collection Complexity** | Demands normalization (`<10` read-only items), state machines (trivial independent toggles like `isMuted`), or heavy trees (Tries/B-Trees) on tiny fixed lists. |
| **Subjective Complexity Splitting** | Demands splitting purely on LOC/nesting/`ast-metrics` without semantic proof (Principle 3). |
| **Pedantic / Stylistic Preference** | Cosmetic renaming, rephrasing, or non-misleading micro-copy preferences (-> Suggestion or remove). |
| **Spec-Induced Regression** | Breaks brownfield legacy format compatibility/active tests, defaults, DOM/CSS contracts, i18n/secondary fields, or `initial intended UXUI` (including overriding existing product patterns with guide defaults) without `INTENTIONALLY_CHANGED`. |
| **Obvious Implementation Signal** | Compiler/syntax trivia or errors with mechanically obvious generalized fixes in CI (Principle 8 -> Suggestion or remove). |
| **False-Positive Continuous Phasing Demand** | Demands vertical slicing or adding/expanding temporary cross-ticket bridges/dual-write shims under `!NC` / `!NC0` / `!NCI`. |
| **False-Positive Intermediate Boot Demand** | Demands app bootability, GUI rendering, or migration runners under `!NC0` / `!NCI`. |
| **False-Positive Plan Decomposition** | Demands splitting a single cohesive deliverable verifiable in one test run. |
| **False-Positive Application Rule on Library/SDK** | Demands process signal handlers, `process.exit()`, `/healthz`, global `TracerProvider`, or direct stdio logging inside a Library/SDK. |
| **False-Positive Enterprise WCAG Demand** | Demands roving `tabindex`, `aria-activedescendant`, arrow-key loops on standard buttons, or screen-reader-only ARIA ID graphs under `PRAGMATIC_PRODUCT_UX`. |
| **False-Positive Mobile/Responsive Demand on Desktop App** | Demands mobile breakpoints, touch targets, swipe affordances, `100dvh`, or `@container` scaling under `DESKTOP_ONLY`. |
| **False-Positive Enterprise Telemetry Demand** / **Implementation Trivia** | Demands remote APM, distributed tracing, `/healthz`, or debug logs in best-effort cleanup/retry loops on non-matching archetypes. |
| **Out-of-Regime ML Demand** | Applies non-matching ML regime rules, ungrounded model bans, or React/DOM rules inside `DataScience`. |

---

## 4. Reviewer Trade-Off & Conflict Resolution Precedence

When remediations conflict (intra-tier or cross-tier), resolve in strict order:
1. **Correctness, Statistical Validity (Zero Leakage & ONNX/Runtime Parity), Zero-Data-Loss Migration & Security** over premature optimization or speculative simplification.
2. **Observability Context (`cause` chaining, trace context)** over micro-benchmarked CPU savings (with `isDebugEnabled()` in hot loops).
3. **Protected Structural Seams** (Principle 3) over speculative-abstraction rejection.
4. **Product-First Precedence** (`Context.md`/User/PRD > Existing Product Patterns & `initial intended UXUI` > Greenfield Defaults) over guide-default aesthetics.
5. **Transactional Safety** over optimistic UI on destructive or irreversible operations.
6. **Startup Migration Runners ($V_1 \to V_2$) & Preparatory Modernization ($S \to B$)** over runtime property sniffing or dual-format loaders.
7. **Browser-Safe Event Coordination** (parent target filtering / custom `preventDefault()`) over `stopPropagation()`.
8. **DOM Identity (`key={id}`) & Synchronous Ref Focus Handoff** over post-render `setTimeout` DOM hacks.
9. **Upstream Ingress Parsing** over downstream callee masking.
