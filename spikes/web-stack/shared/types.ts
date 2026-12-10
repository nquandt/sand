// The Item and ToolDetail types of docs/ui-architecture.md section 8 (copy; keep them the same).

export type Item =
  | { kind: "user_message"; id: string; text: string }
  | { kind: "assistant_message" | "reasoning"; id: string; text: string }
  | {
      kind: "tool_call"; id: string; name: string; status: "running" | "completed" | "failed" | "canceled";
      detail: ToolDetail; error?: string; parentItemId?: string;
    }
  | { kind: "todo"; id: string; entries: { text: string; status: "pending" | "in_progress" | "completed" }[] }
  | { kind: "subagent"; id: string; title?: string; status: "running" | "completed" | "failed" | "canceled" }
  | { kind: "compaction"; id: string; status: "running" | "completed" };

export type ToolDetail =
  | { type: "shell"; command: string; cwd?: string; output?: string; exitCode?: number }
  | { type: "read"; path: string }
  | { type: "edit"; path: string; diff?: string }
  | { type: "write"; path: string }
  | { type: "search"; query: string; resultCount?: number }
  | { type: "fetch"; url: string }
  | { type: "other"; title?: string; input?: unknown; output?: unknown };

// The stream of section 9: a durable event has a sequence number; a draft frame has none
// and carries the full text of a growing assistant message.
export type StreamEvent =
  | { seq: number; type: "item.upsert"; item: Item }
  | { type: "draft"; itemId: string; kind: "assistant_message" | "reasoning"; text: string };
