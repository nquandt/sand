/**
 * The rules that make the status, the attention, and the transcript from the events of a session.
 * Pure functions with no I/O. The store uses them in its transaction. A client can use `Transcript`.
 */
import type { AgentRequest, Attention, Item, SessionEvent, SessionStatus } from "../../contract/session.ts";
import { redactSecrets } from "../redact.ts";

/** The end events of a turn. A turn has exactly one. */
export const TURN_END = new Set(["turn.completed", "turn.failed", "turn.canceled"]);

/** The status after one event. The service sets `starting`, `paused`, and `moving` itself. */
export function statusAfter(status: SessionStatus, type: string): SessionStatus {
  if (status === "archived") return status;
  switch (type) {
    case "turn.started":
      return "running";
    case "turn.completed":
    case "turn.canceled":
      return "idle";
    case "turn.failed":
      return "failed";
    // E8a: the harness stopped for a park; the prompt waits for the answers (docs/elicitation.md, section 3.5).
    case "turn.parked":
      return "paused";
    case "runtime.exited":
      return status === "running" || status === "starting" ? "failed" : status;
    case "bridge.connected":
      return status === "starting" ? "idle" : status;
    default:
      return status;
  }
}

/** The attention of a session. `error` first, then the open requests, then an unread turn. */
export function attentionOf(input: {
  status: SessionStatus;
  openRequestKinds: AgentRequest["kind"][];
  lastTurnEndSeq: number;
  lastReadSeq: number;
}): Attention {
  if (input.status === "archived") return "none";
  if (input.status === "failed" && input.lastTurnEndSeq > input.lastReadSeq) return "error";
  if (input.openRequestKinds.some((kind) => kind === "permission" || kind === "plan")) return "approval";
  if (input.openRequestKinds.length > 0) return "input";
  if (input.lastTurnEndSeq > input.lastReadSeq) return input.status === "failed" ? "error" : "review";
  return "none";
}

const OUTPUT_LIMIT = 2000;

/** The text of an item that goes into the search index. Full tool output does not go in; only its start. */
export function itemText(item: Item): string {
  switch (item.kind) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "tool_call": {
      const d = item.detail;
      const head =
        d.type === "shell" ? `${d.command}\n${(d.output ?? "").slice(0, OUTPUT_LIMIT)}`
        : d.type === "read" || d.type === "write" ? d.path
        : d.type === "edit" ? `${d.path}\n${(d.diff ?? "").slice(0, OUTPUT_LIMIT)}`
        : d.type === "search" ? d.query
        : d.type === "fetch" ? d.url
        : (d.title ?? "");
      return `${item.name} ${head}`.trim();
    }
    case "todo":
      return item.entries.map((entry) => entry.text).join("\n");
    case "subagent":
      return [item.agent, item.title].filter(Boolean).join(" ");
    case "background_job":
      return item.label;
    case "compaction":
      return "";
    case "notice":
      return item.text;
  }
}

/**
 * The transcript of one session in memory: the items in the sequence of their first event,
 * the open requests, and the status. The client and the tests use it. It ignores an event with an old `seq`.
 */
export class Transcript {
  readonly items = new Map<string, { item: Item; firstSeq: number; lastSeq: number }>();
  readonly requests = new Map<string, AgentRequest>();
  status: SessionStatus = "idle";
  lastSeq = 0;
  lastTurnEndSeq = 0;
  /** The text of an item that grows. A durable upsert of the item deletes it. */
  readonly drafts = new Map<string, string>();

  apply(event: SessionEvent): boolean {
    if (event.seq <= this.lastSeq) return false;
    this.lastSeq = event.seq;
    const data = event.data as Record<string, unknown>;
    switch (event.type) {
      case "item.upsert": {
        const item = data.item as Item;
        const before = this.items.get(item.id);
        this.items.set(item.id, { item, firstSeq: before?.firstSeq ?? event.seq, lastSeq: event.seq });
        this.drafts.delete(item.id);
        break;
      }
      case "request.opened": {
        const request = data.request as AgentRequest;
        this.requests.set(request.id, request);
        break;
      }
      case "request.closed":
      case "request.resolved":
        this.requests.delete(data.requestId as string);
        break;
    }
    if (TURN_END.has(event.type)) {
      this.lastTurnEndSeq = event.seq;
      this.requests.clear();
    }
    this.status = statusAfter(this.status, event.type);
    return true;
  }

  draft(itemId: string, text: string): void {
    this.drafts.set(itemId, text);
  }

  /** The items in the sequence of their first event. */
  list(): Item[] {
    return [...this.items.values()].sort((a, b) => a.firstSeq - b.firstSeq).map((entry) => entry.item);
  }
}

// ------------------------------------------------------------------ failures in the transcript (0.9.3)

export type NoticeItem = Extract<Item, { kind: "notice" }>;

/** The error codes of a provider for a model that the account, the policy, or the client cannot use. */
export const MODEL_DENIED = /model_not_available_for_integrator|model_not_supported|model_not_available|model_access_denied/;

const MAX_NOTICE = 1500;

/**
 * Remove credentials from an error text of a provider or a harness, and make it short. The UI shows the text:
 * thus no token, no cookie, and no full dump of an authenticated request goes to the page.
 */
export function redact(text: string): string {
  const out = redactSecrets(text).trim();
  return out.length > MAX_NOTICE ? `${out.slice(0, MAX_NOTICE)}…` : out;
}

/** What the person can do after a failed prompt. */
export function recoveryOf(message: string, code?: string): string {
  const text = `${message} ${code ?? ""}`;
  if (MODEL_DENIED.test(text)) {
    return "The provider does not let your account, your organization policy, or this client use this model. Select a different model, then select Retry.";
  }
  if (/\b401\b|unauthori[sz]ed|invalid[_ ](?:api[_ ]key|token)|expired/i.test(text)) {
    return "The model login is not valid. Sign in to the provider again on the Settings page, then select Retry.";
  }
  if (/\b429\b|rate[_ ]?limit|quota/i.test(text)) return "The provider limits your requests now. Wait some minutes, then select Retry.";
  if (code === "sandbox_resources") return "The sandbox may have run out of memory or another resource. Check its size and logs, then select Retry.";
  if (code === "harness_exited") return "The agent exited before the prompt finished. Check the sandbox logs and resources, then select Retry.";
  if (code === "process_exited") return "The agent stopped. Select Retry to run the prompt again.";
  return "Select Retry to run the prompt again, or select a different model first.";
}

/**
 * The transcript notice of a durable `notice` event (warning or error) or of a `turn.failed` event. Null: no notice.
 * `previous`: the last such notice of the same turn. A failed turn with the same error as that notice updates it
 * (the same item ID), thus the transcript shows one notice for one error. The item IDs come from the `seq` of the
 * event: the store can make the same items again from an old log.
 */
export function failureNotice(
  event: { seq: number; type: string; data: unknown },
  previous: NoticeItem | null,
  model?: string | null,
): NoticeItem | null {
  const data = (event.data ?? {}) as Record<string, unknown>;
  if (event.type === "notice") {
    if (data.level !== "error" && data.level !== "warning") return null;
    const message = typeof data.message === "string" ? redact(data.message) : "";
    if (!message) return null;
    return { kind: "notice", id: `notice_e${event.seq}`, text: message, level: data.level === "error" ? "error" : "info" };
  }
  if (event.type !== "turn.failed") return null;
  const message = redact(String(data.message ?? "")) || "no reason";
  const code = typeof data.code === "string" ? data.code : undefined;
  const head = model ? `The prompt failed with the model ${model}:` : "The prompt failed:";
  const text = `${head} ${message}${code && !message.includes(code) ? ` (${code})` : ""}\n\n${recoveryOf(message, code)}`;
  const same = previous && (previous.text.includes(message) || message.includes(previous.text));
  return { kind: "notice", id: same ? previous.id : `notice_e${event.seq}`, text, level: "error" };
}
/** The notices of an old log, in the sequence of the log (the backfill of the store for 0.9.2 sessions). */
export function failureNotices(events: { seq: number; type: string; data: unknown }[], model?: string | null): { item: NoticeItem; seq: number }[] {
  const out = new Map<string, { item: NoticeItem; seq: number }>();
  let previous: NoticeItem | null = null;
  for (const event of events) {
    if (event.type === "turn.started") previous = null;
    const item = failureNotice(event, previous, model);
    if (item) out.set(item.id, { item, seq: out.get(item.id)?.seq ?? event.seq });
    // A notice of one turn does not merge with the failure of a later turn.
    if (TURN_END.has(event.type)) previous = null;
    else if (item) previous = item;
  }
  return [...out.values()];
}
