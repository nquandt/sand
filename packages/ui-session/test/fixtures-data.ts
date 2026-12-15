// Fixtures of the data-layer tests: a session, its snapshot, and stream events.
import type { Item, SessionSnapshot, SessionSummary, StreamEvent } from "@sand/client-core/types.ts";

export function summary(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id, title: `Session ${id}`, project: { id: "p", name: "Project", kind: "personal" }, repos: [], harness: "omp", harnessLabel: "OMP",
    backend: { id: "azure", kind: "azure", label: "Azure", state: "online" }, mode: "chat", status: "idle", attention: "none", unread: false,
    createdAt: 1, updatedAt: 1, capabilities: [], config: { models: [] }, ...extra,
  };
}

export const message = (id: string, text: string): Item => ({ kind: "assistant_message", id, text });

export function snapshot(id: string, items: Item[] = [], lastSeq = 0): SessionSnapshot {
  return {
    session: summary(id), items, requests: [], queue: [], usage: { source: "none", requests: 0 }, failure: null, lastSeq,
  };
}

export const upsert = (seq: number, item: Item): StreamEvent => ({ seq, type: "item.upsert", item });
