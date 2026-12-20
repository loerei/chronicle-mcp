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

export function getAdapter(name: string): HistoryAdapter | undefined {
  const found = ADAPTERS.find((a) => a.name === name);
  if (found) return found;
  if (name === "antigravity") return getAntigravityAdapter();
  return undefined;
}

export function getInboxForSession(sessionId: string, adapterName?: string): SessionInbox | undefined {
  if (adapterName) {
    return getAdapter(adapterName)?.getInbox?.(sessionId);
  }
  for (const adapter of ADAPTERS) {
    const inbox = adapter.getInbox?.(sessionId);
    if (inbox) return inbox;
  }
  return getAdapter("antigravity")?.getInbox?.(sessionId);
}

export function checkMessageDeliveryForSession(
  recipientId: string,
  messageId?: string,
  senderId?: string,
  adapterName?: string,
): { isDelivered: boolean; pendingCount: number } | undefined {
  if (adapterName) {
    return getAdapter(adapterName)?.checkMessageDelivery?.(recipientId, messageId, senderId);
  }
  for (const adapter of ADAPTERS) {
    const result = adapter.checkMessageDelivery?.(recipientId, messageId, senderId);
    if (result) return result;
  }
  return getAdapter("antigravity")?.checkMessageDelivery?.(recipientId, messageId, senderId);
}

export function getSessionArtifactDir(sessionId: string, adapterName?: string): string | null {
  if (adapterName) {
    return getAdapter(adapterName)?.getSessionArtifactDir?.(sessionId) ?? null;
  }
  for (const adapter of ADAPTERS) {
    const dir = adapter.getSessionArtifactDir?.(sessionId);
    if (dir && fs.existsSync(dir)) return dir;
  }
  return getAdapter("antigravity")?.getSessionArtifactDir?.(sessionId) ?? null;
}

export function getArtifactDirs(): string[] {
  const dirs: string[] = [];
  for (const adapter of ADAPTERS) {
    const dir = adapter.getArtifactBaseDir?.();
    if (dir) dirs.push(dir);
  }
  return dirs;
}

export function formatSessionLink(sessionId: string, adapterName?: string, title?: string): string {
  const displayTitle = title || sessionId;
  const uri = getAdapter(adapterName ?? "antigravity")?.formatSessionUri?.(sessionId) ?? `conversation://${sessionId}`;
  return `[${displayTitle}](${uri})`;
}

export * from "./types.js";
