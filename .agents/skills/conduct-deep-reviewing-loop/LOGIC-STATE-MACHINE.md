# State Machines, Lifecycles, and Transition Invariants

Audits transition matrix completeness, illegal state rejection, re-entrancy and async transition safety, idempotent event replay, post-commit side-effect isolation, and stuck-state recovery.

## Domain Audit Checklist

### 1. Transition Matrix Completeness & Rejection
- [ ] **Exhaustive `(CurrentState, IncomingEvent)` Handling**: Verify transition reducers/handlers explicitly cover every valid `(CurrentState, IncomingEvent)` pair using discriminated unions (`never` exhaustiveness check in TypeScript or equivalent).
- [ ] **Fail-Fast Illegal Transition Rejection**: Confirm invalid events for the current state return a structured error or throw explicitly, rather than silently returning the unmodified state or falling through to a permissive `default` branch.

### 2. Mutation Atomicity, Re-Entrancy & Idempotent Replay
- [ ] **Async & Re-Entrant Transition Serialization**: When transitions perform async I/O or invoke callbacks that may dispatch nested events, serialize transitions (queue/lock) or enforce optimistic state-version checks (`WHERE id = ? AND state = ? AND version = ?`) so overlapping events cannot interleave and corrupt state.
- [ ] **Idempotent Event Replay**: For webhooks, message-queue consumers, or retried commands, verify re-delivering an event for an already-committed terminal or target state is recognized as a safe no-op without re-firing downstream side effects.
- [ ] **Post-Commit Side-Effect Isolation**: Ensure external side effects (emails, payment captures, IPC broadcasts, webhook emissions) execute strictly *after* the state transition commits (or via a transactional outbox), never inside a transaction that may roll back.

### 3. Transient State Recovery
- [ ] **Bounded Transient States (`PENDING` / `PROCESSING`)**: Every transient in-flight state MUST define an explicit timeout, cancellation, or background reconciliation transition so a mid-flight crash cannot strand entities permanently.

## Concrete Anti-Patterns

### Anti-Pattern 1: Silent Default Fall-Through & Pre-Commit Side Effect

```typescript
// BAD: Unhandled transitions silently succeed as no-ops, and email fires before DB commit.
type OrderState = "DRAFT" | "SUBMITTED" | "APPROVED";
type OrderEvent = "SUBMIT" | "APPROVE";

async function transitionBad(order: { id: string; state: OrderState }, event: OrderEvent) {
  if (order.state === "DRAFT" && event === "SUBMIT") {
    await sendReceiptEmail(order.id); // Fires even if DB update below fails!
    await db.updateOrderState(order.id, "SUBMITTED");
    return "SUBMITTED";
  }
  return order.state; // Silently ignores invalid (DRAFT, APPROVE) instead of rejecting!
}

// GOOD: Exhaustive transition matrix, optimistic CAS guard, and post-commit side effect
type TransitionResult = { nextState: OrderState; sideEffect?: () => Promise<void> };

function computeTransition(state: OrderState, event: OrderEvent): TransitionResult {
  switch (state) {
    case "DRAFT":
      if (event === "SUBMIT") return { nextState: "SUBMITTED", sideEffect: () => sendReceiptEmail("...") };
      break;
    case "SUBMITTED":
      if (event === "APPROVE") return { nextState: "APPROVED" };
      break;
    case "APPROVED":
      break;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
  throw new Error(`Illegal transition: ${state} -> ${event}`);
}

async function transitionSafe(order: { id: string; state: OrderState; version: number }, event: OrderEvent) {
  const { nextState, sideEffect } = computeTransition(order.state, event);
  const updated = await db.compareAndSwapState(order.id, order.state, order.version, nextState);
  if (!updated) throw new Error(`Concurrent state conflict on order ${order.id}`);
  if (sideEffect) await sideEffect(); // Executes strictly after durable state commit
  return nextState;
}
```

## Failure Modes & Mitigations

| Failure Mode | Root Cause | Mitigation |
| :--- | :--- | :--- |
| **Silent Invalid State Progression** | `switch`/`if` falls through returning unmodified state on unexpected `(State, Event)`. | Enforce exhaustive state switches and throw/reject explicitly on illegal transitions. |
| **Phantom Side Effects on Rollback** | Email/payment/IPC call runs before DB state commit fails or rolls back. | Trigger side effects strictly after commit or persist them atomically in a transactional outbox. |
| **Concurrent Transition Overwrite** | Two overlapping events read the same state before async commit and clobber each other. | Serialize transitions per entity or guard persistence with optimistic CAS (`WHERE state = ? AND version = ?`). |
| **Permanently Stuck Transient Entity** | Process crashes while entity is in `PROCESSING` / `PENDING` with no recovery path. | Define explicit lease/timeout expiration transitions or periodic reconciliation sweepers. |
