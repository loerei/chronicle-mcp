import fs from "node:fs";
import { getAntigravityAdapter, onAntigravityAdapterChange } from "./antigravity/index.js";
import { CursorAdapter } from "./cursor/index.js";
import type { HistoryAdapter, SessionInbox } from "./types.js";

// Keep ADAPTERS as a mutable array (McpProtocolContract.test.ts mutates it via ADAPTERS.splice(...)).
export const ADAPTERS: HistoryAdapter[] = [getAntigravityAdapter(), new CursorAdapter()];

onAntigravityAdapterChange((active) => {
  const idx = ADAPTERS.findIndex((a) => a.name === "antigravity");
  if (idx !== -1) ADAPTERS[idx] = active;
});

export function getAdapter(name: string, adapters?: readonly HistoryAdapter[]): HistoryAdapter | undefined {
  const list = adapters ?? ADAPTERS;
  const allowGlobalFallback = adapters === undefined;
  const found = list.find((a) => a.name === name);
  if (found) return found;
  if (allowGlobalFallback && name === "antigravity") return getAntigravityAdapter();
  return undefined;
}

export function getInboxForSession(
  sessionId: string,
  adapterName?: string,
  adapters?: readonly HistoryAdapter[],
): SessionInbox | undefined {
  const list = adapters ?? ADAPTERS;
  const allowGlobalFallback = adapters === undefined;
  if (adapterName) {
    return getAdapter(adapterName, adapters)?.getInbox?.(sessionId);
  }
  for (const adapter of list) {
    const inbox = adapter.getInbox?.(sessionId);
    if (inbox) return inbox;
  }
  if (allowGlobalFallback) {
    return getAdapter("antigravity", adapters)?.getInbox?.(sessionId);
  }
  return undefined;
}

export function checkMessageDeliveryForSession(
  recipientId: string,
  messageId?: string,
  senderId?: string,
  adapterName?: string,
  adapters?: readonly HistoryAdapter[],
): { isDelivered: boolean; pendingCount: number } | undefined {
  const list = adapters ?? ADAPTERS;
  const allowGlobalFallback = adapters === undefined;
  if (adapterName) {
    return getAdapter(adapterName, adapters)?.checkMessageDelivery?.(recipientId, messageId, senderId);
  }
  for (const adapter of list) {
    const result = adapter.checkMessageDelivery?.(recipientId, messageId, senderId);
    if (result) return result;
  }
  if (allowGlobalFallback) {
    return getAdapter("antigravity", adapters)?.checkMessageDelivery?.(recipientId, messageId, senderId);
  }
  return undefined;
}

export function getSessionArtifactDir(
  sessionId: string,
  adapterName?: string,
  adapters?: readonly HistoryAdapter[],
): string | null {
  const list = adapters ?? ADAPTERS;
  const allowGlobalFallback = adapters === undefined;
  if (adapterName) {
    return getAdapter(adapterName, adapters)?.getSessionArtifactDir?.(sessionId) ?? null;
  }
  for (const adapter of list) {
    const dir = adapter.getSessionArtifactDir?.(sessionId);
    if (dir && fs.existsSync(dir)) return dir;
  }
  if (allowGlobalFallback) {
    return getAdapter("antigravity", adapters)?.getSessionArtifactDir?.(sessionId) ?? null;
  }
  return null;
}

export function getArtifactDirs(adapters?: readonly HistoryAdapter[]): string[] {
  const list = adapters ?? ADAPTERS;
  const dirs: string[] = [];
  for (const adapter of list) {
    const dir = adapter.getArtifactBaseDir?.();
    if (dir) dirs.push(dir);
  }
  return dirs;
}

export function formatSessionLink(
  sessionId: string,
  adapterName?: string,
  title?: string,
  adapters?: readonly HistoryAdapter[],
): string {
  const displayTitle = title || sessionId;
  const uri =
    getAdapter(adapterName ?? "antigravity", adapters)?.formatSessionUri?.(sessionId) ?? `conversation://${sessionId}`;
  return `[${displayTitle}](${uri})`;
}

export * from "./types.js";
