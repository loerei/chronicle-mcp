import { AntigravityAdapter } from "./Antigravity.js";
import { CursorAdapter } from "./Cursor.js";
import type { HistoryAdapter } from "./types.js";

export const ADAPTERS: HistoryAdapter[] = [new AntigravityAdapter(), new CursorAdapter()];

export * from "./types.js";
