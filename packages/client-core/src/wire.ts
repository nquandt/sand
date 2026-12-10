// The wire format of the control plane (src/contract/session.ts and src/control/sessions/api.ts), and the
// conversion to the types of the UI (web/src/lib/types.ts). No DOM and no framework code: the tests of the
// repository root import this file. Keep the wire types the same as the contract.
import type {
  AgentRequest, Attention, Backend, Capability, Item, PromptFailure, QueuedPrompt, SearchHit, SessionConfigState, SessionSnapshot,
  SessionStatus, SessionSummary, StreamEvent,
} from "./types.ts";
import { addUsageEvent, emptyUsageTotals, usageView, type UsageEventData, type UsageTotals } from "./usage.ts";

/** A session as the control plane sends it (`Session` of the contract). */
export interface WireSession {
  id: string;
  projectId: string;
  title: string;
  ownerUserId: string;
  visibility: "private" | "project";
  mode: "chat" | "terminal";
  source: "bridge" | "capture";
  harness: string;
  status: SessionStatus;
  statusVersion: number;
  attention: Attention;
  currentSandboxId: string | null;
  /** 0.9.6: repository keys (owner/name); absent from an older control plane. */
  repos?: string[];
  /** R13: read through the Git proxy by the sandbox (a clone or a fetch); not a grant; absent from an older control plane. */
  usedRepos?: string[];
  /** Reported by the agent's bridge: untrusted, display only. */
  reportedRepos?: string[];
  backend: string;
  capabilities: string[];
  lastSeq: number;
  lastReadSeq: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** 0.9.14: the time of the last checkpoint; absent from an older control plane. */
  savedAt?: string | null;
  /** Opaque labels are available for client-side grouping; Sand does not interpret them. */
  labels?: Record<string, string>;
}

export interface WirePrompt {
  id: string;
  content: string;
  intent: "queue" | "steer";
  status: "queued" | "processing" | "completed" | "failed" | "canceled";
}

/** The answer of `GET /v1/sessions/{id}`. */
export interface WireSnapshot {
  session: WireSession;
  queue: WirePrompt[];
  requests: { request: AgentRequest; promptId: string | null; createdAt: string }[];
  /** The newest items first (the order of the store). */
  items: { item: Item; firstSeq: number; lastSeq: number }[];
  drafts: { promptId: string | null; itemId: string; itemKind: "assistant_message" | "reasoning"; text: string }[];
  config: SessionConfigState | null;
  /** 0.9.3: the last prompt, if it failed. The error is redacted. */
  failure?: PromptFailure | null;
  bridge: boolean;
  lastSeq: number;
  /** The fold of all usage events of the log up to `lastSeq` (usage.ts). No value: an older control plane. */
  usage?: UsageTotals;
}

/** One durable record of the log (`SessionEvent` of the contract). */
export interface WireEvent {
  sessionId: string;
  seq: number;
  id: string;
  type: string;
  itemId: string | null;
  promptId: string | null;
  actor: string;
  data: unknown;
  createdAt: string;
}

export interface WireSearchHit {
  sessionId: string;
  sessionTitle: string;
  itemId: string;
  kind: string;
  snippet: string;
  seq: number;
  updatedAt: string;
}

/** A frame of the session stream: the SSE event name and the parsed data. */
export interface WireFrame {
  id?: string;
  event: string;
  data: unknown;
}

const TURN_END = new Set(["turn.completed", "turn.failed", "turn.canceled"]);
const time = (value: string | null | undefined) => (value ? Date.parse(value) : 0);

/** The backend of a session. The control plane gives only the name of the backend. [preview] */
export function toBackend(name: string): Backend {
  return { id: name, kind: name.startsWith("azure") ? "azure" : "docker", label: name, state: "online" };
}

/** The repository keys of a session in order: owned, used, reported, each key once (lower case). */
export function sessionRepos(session: Pick<WireSession, "repos" | "usedRepos" | "reportedRepos">): string[] {
  const out: string[] = [];
  for (const repo of [...(session.repos ?? []), ...(session.usedRepos ?? []), ...(session.reportedRepos ?? [])]) {
    if (!out.some((other) => other.toLowerCase() === repo.toLowerCase())) out.push(repo);
  }
  return out;
}

export function toSummary(session: WireSession, config: SessionConfigState | null = null): SessionSummary {
  return {
    id: session.id,
    title: session.title,
    ...(session.labels ? { labels: session.labels } : {}),
    // The control plane has no project names yet. [preview]
    project: { id: session.projectId, name: session.projectId, kind: "personal" },
    // The grouping (by the first), the search and the header use all: the keys of the owner, then those that the Git
    // proxy saw the sandbox read, then those that the bridge reported. `reportedRepos` tells the clients which keys
    // the agent reported.
    repos: sessionRepos(session),
    reportedRepos: session.reportedRepos ?? [],
    harness: session.harness,
    harnessLabel: session.harness,
    backend: toBackend(session.backend),
    mode: session.mode,
    status: session.status,
    attention: session.attention,
    unread: session.lastSeq > session.lastReadSeq,
    createdAt: time(session.createdAt),
    updatedAt: time(session.updatedAt),
    ...(session.archivedAt ? { archivedAt: time(session.archivedAt) } : {}),
    ...(session.savedAt ? { savedAt: time(session.savedAt) } : {}),
    capabilities: session.capabilities as Capability[],
    config: {
      ...(config ?? { models: [] }),
      approvalMode: config?.approvalMode ?? "auto",
      approvalStatus: config?.approvalStatus ?? "applied",
    },
    ...(session.currentSandboxId ? { sandboxId: session.currentSandboxId } : {}),
  };
}

export function toSearchHit(hit: WireSearchHit): SearchHit {
  return {
    sessionId: hit.sessionId,
    sessionTitle: hit.sessionTitle,
    itemId: hit.itemId,
    itemKind: hit.kind as Item["kind"],
    snippet: hit.snippet,
    at: time(hit.updatedAt),
    ended: false,
  };
}

// The server is the authority: it redacts `message` of notice and turn.failed events before it stores them, so the
// stream is already clean. This copy is only a fallback. The snapshot has a redacted failure too;
// the stream gets the same treatment here. Keep these the same as `redact` and `recoveryOf` of
// src/control/sessions/reducer.ts (the web app has no import from src/).
const SECRETS: [RegExp, string][] = [
  [/("?(?:authorization|proxy-authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|cookie|set-cookie|password|secret)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi, "$1[redacted]"],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(?:gh[opusr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "[redacted]"],
  [/\btid=[^\s"']+/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]"],
];

export function redactError(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
  out = out.trim();
  return out.length > 1500 ? `${out.slice(0, 1500)}…` : out;
}

export function recoveryOf(message: string, code?: string): string {
  const text = `${message} ${code ?? ""}`;
  if (/model_not_available_for_integrator|model_not_supported|model_not_available|model_access_denied/.test(text)) {
    return "The provider does not let your account, your organization policy, or this client use this model. Select a different model, then select Retry.";
  }
  if (/\b401\b|unauthori[sz]ed|invalid[_ ](?:api[_ ]key|token)|expired/i.test(text)) {
    return "The model login is not valid. Sign in to the provider again on the Settings page, then select Retry.";
  }
  if (/\b429\b|rate[_ ]?limit|quota/i.test(text)) return "The provider limits your requests now. Wait some minutes, then select Retry.";
  if (code === "process_exited") return "The agent stopped. Select Retry to run the prompt again.";
  return "Select Retry to run the prompt again, or select a different model first.";
}

/**
 * The conversion of one session: the snapshot first, then the frames of the stream. It keeps the queue and the
 * usage, because the log has events for each prompt, not the full queue. It ignores an event with an old `seq`.
 */
export class SessionConverter {
  private queue: QueuedPrompt[] = [];
  /** The usage totals of the session: from the snapshot, then each stream event. */
  private totals: UsageTotals = emptyUsageTotals();
  /** The model of the session, for the failure: the choice of the person, else the model that the harness reported. */
  private model: string | undefined;
  private chosen = false;
  /** The last durable event that the converter saw. The stream cursor (`Last-Event-ID`). */
  lastSeq = 0;

  snapshot(wire: WireSnapshot): SessionSnapshot {
    this.queue = wire.queue
      .filter((p) => p.status === "queued" || p.status === "processing")
      .map((p) => ({ id: p.id, text: p.content, intent: p.intent, status: p.status as QueuedPrompt["status"] }));
    // The control plane folds the usage events of the full log up to `lastSeq` (an older control plane: none).
    this.totals = wire.usage ?? emptyUsageTotals();
    this.lastSeq = wire.lastSeq;
    this.model = wire.config?.desiredModel ?? wire.config?.model;
    this.chosen = wire.config?.desiredModel !== undefined;
    const items = [...wire.items].sort((a, b) => a.firstSeq - b.firstSeq).map((entry) => entry.item);
    return {
      session: toSummary(wire.session, wire.config),
      items,
      requests: wire.requests.map((entry) => entry.request),
      queue: this.queue.slice(),
      usage: usageView(this.totals),
      failure: wire.failure ?? null,
      lastSeq: wire.lastSeq,
    };
  }

  /**
   * The UI event of one stream frame, or undefined when the UI has no use for it.
   * The stream sends the drafts of the items that grow at each connect, thus the snapshot needs no drafts.
   */
  frame(frame: WireFrame): StreamEvent | undefined {
    if (frame.event === "heartbeat") return undefined;
    if (frame.event === "draft") {
      const d = frame.data as { itemId: string; itemKind: "assistant_message" | "reasoning"; text: string };
      return { type: "draft", itemId: d.itemId, kind: d.itemKind, text: d.text };
    }
    if (frame.event === "status") {
      const d = frame.data as { status: SessionStatus; attention: Attention };
      return { type: "status", status: d.status, attention: d.attention };
    }
    if (frame.event === "resync") return { type: "resync" };
    if (frame.id === undefined) return undefined;
    return this.event(frame.data as WireEvent);
  }

  /** The UI event of one durable event of the log. One log event gives one UI event or none. */
  event(event: WireEvent): StreamEvent | undefined {
    if (event.seq <= this.lastSeq) return undefined;
    this.lastSeq = event.seq;
    const seq = event.seq;
    const data = (event.data ?? {}) as Record<string, unknown>;
    switch (event.type) {
      case "item.upsert":
        return { seq, type: "item.upsert", item: data.item as Item };
      case "request.opened":
        return { seq, type: "request.opened", request: data.request as AgentRequest };
      case "request.closed":
        return { seq, type: "request.closed", requestId: data.requestId as string, outcome: data.outcome as "allowed" };
      case "request.resolved": {
        const resolution = data.resolution as { type?: string } | undefined;
        const outcome = resolution?.type === "deny" ? "denied" : resolution?.type === "answer" ? "answered" : "allowed";
        return { seq, type: "request.closed", requestId: data.requestId as string, outcome };
      }
      case "prompt.queued":
        this.queue = [...this.queue.filter((p) => p.id !== data.promptId),
          { id: data.promptId as string, text: String(data.content ?? ""), intent: (data.intent as "queue" | "steer") ?? "queue", status: "queued" }];
        return { seq, type: "queue.changed", queue: this.queue.slice() };
      case "prompt.started":
        this.queue = this.queue.map((p) => (p.id === data.promptId ? { ...p, status: "processing" } : p));
        return { seq, type: "queue.changed", queue: this.queue.slice() };
      case "prompt.completed":
      case "prompt.canceled":
        this.queue = this.queue.filter((p) => p.id !== data.promptId);
        return { seq, type: "queue.changed", queue: this.queue.slice() };
      case "usage": {
        // The fold of usage.ts: the requests add up; a session total of the harness is only a fallback.
        this.totals = addUsageEvent(this.totals, data as UsageEventData);
        return { seq, type: "usage", usage: usageView(this.totals) };
      }
      case "session.created": {
        const approvalMode = data.approvalMode;
        const approvalStatus = data.approvalStatus === "pending" ? "pending" : "applied";
        return approvalMode === "auto" || approvalMode === "ask"
          ? { seq, type: "config", config: { approvalMode, approvalStatus } }
          : undefined;
      }
      case "config.changed": {
        const config = (data.config ?? {}) as Partial<SessionConfigState>;
        if (!this.chosen && config.model) this.model = config.model;
        return { seq, type: "config", config };
      }
      case "config.choice": {
        const choice = data as {
          desiredModel?: string; configStatus?: "pending" | "applied" | "rejected"; configError?: string;
          approvalMode?: "auto" | "ask"; approvalStatus?: "pending" | "applied" | "rejected"; approvalError?: string;
        };
        const config: Partial<SessionConfigState> = {};
        if ("desiredModel" in choice || "configStatus" in choice || "configError" in choice) {
          config.desiredModel = choice.desiredModel;
          config.configStatus = choice.configStatus;
          config.configError = choice.configError;
          if (choice.desiredModel) { this.model = choice.desiredModel; this.chosen = true; }
        }
        if ("approvalMode" in choice || "approvalStatus" in choice || "approvalError" in choice) {
          config.approvalMode = choice.approvalMode;
          config.approvalStatus = choice.approvalStatus;
          config.approvalError = choice.approvalError;
        }
        return { seq, type: "config", config };
      }
      case "session.saved":
        return { seq, type: "saved", at: time(typeof data.at === "string" ? data.at : event.createdAt) };
      case "turn.completed": {
        this.queue = this.queue.filter((p) => p.status !== "processing");
        return { seq, type: "turn.completed", ...(event.promptId ? { promptId: event.promptId } : {}), queue: this.queue.slice() };
      }
      case "turn.failed": {
        // One log event, one UI event: the failure, and the queue after the failed prompt left it.
        const failed = this.queue.find((p) => p.status === "processing") ?? this.queue.find((p) => p.id === event.promptId);
        this.queue = this.queue.filter((p) => p.status !== "processing");
        const error = redactError(String(data.message ?? "")) || "no reason";
        const code = typeof data.code === "string" ? data.code : undefined;
        const failure: PromptFailure = {
          promptId: event.promptId ?? failed?.id ?? "", content: failed?.text ?? "", error, recovery: recoveryOf(error, code),
          ...(this.model ? { model: this.model } : {}),
        };
        return { seq, type: "failure", failure, queue: this.queue.slice() };
      }
      default:
        if (TURN_END.has(event.type)) {
          // The end of a turn ends the prompt that the turn processed.
          const before = this.queue.length;
          this.queue = this.queue.filter((p) => p.status !== "processing");
          if (this.queue.length !== before) return { seq, type: "queue.changed", queue: this.queue.slice() };
        }
        return undefined;
    }
  }
}
