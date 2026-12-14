// The types of docs/ui-architecture.md section 8 and section 9 (a copy; keep them the same).
// A later phase imports these from the `contracts` package.

export type Item =
  | { kind: "user_message"; id: string; text: string; author?: string; promptId?: string; parentItemId?: string }
  | { kind: "assistant_message" | "reasoning"; id: string; text: string; parentItemId?: string }
  | {
      kind: "tool_call"; id: string; name: string; status: "running" | "completed" | "failed" | "canceled";
      detail: ToolDetail; error?: string; parentItemId?: string;
    }
  | { kind: "todo"; id: string; entries: TodoEntry[]; parentItemId?: string }
  | {
      kind: "subagent"; id: string; agent?: string; title?: string; parentItemId?: string;
      status: "running" | "completed" | "failed" | "canceled";
    }
  | { kind: "background_job"; id: string; label: string; parentItemId?: string; status: "running" | "completed" | "failed" | "canceled" }
  | { kind: "compaction"; id: string; status: "running" | "completed"; parentItemId?: string }
  /** A line of the control plane, not of the agent. For example "Making the sandbox". */
  | { kind: "notice"; id: string; text: string; level: "info" | "error"; parentItemId?: string };

export interface TodoEntry { text: string; group?: string; status: "pending" | "in_progress" | "completed" }

export type ToolDetail =
  | { type: "shell"; command: string; cwd?: string; output?: string; exitCode?: number }
  | { type: "read"; path: string }
  | { type: "edit"; path: string; diff?: string }
  | { type: "write"; path: string }
  | { type: "search"; query: string; resultCount?: number }
  | { type: "fetch"; url: string }
  | { type: "other"; title?: string; input?: unknown; output?: unknown };

export interface FormField {
  name: string;
  label: string;
  kind: "choice" | "text";
  multi: boolean;
  required: boolean;
  options?: { value: string; label: string }[];
  other: boolean;
  multiline: boolean;
  defaults: string[];
}

export interface AgentRequest {
  id: string;
  toolCallItemId?: string;
  kind: "permission" | "question" | "choice" | "plan";
  title: string;
  /** Mock only: a short preview of what the agent wants to do (a command, a path). */
  preview?: string;
  options?: string[];
  allowOther?: boolean;
  questions?: { id: string; header?: string; text: string; options: string[]; multiSelect: boolean; defaults?: string[]; optional?: boolean }[];
  form?: { html?: string; fields: FormField[] };
}

export interface OpenRequest {
  id: string;
  sessionId: string;
  promptId: string | null;
  request: AgentRequest;
  status: "open" | "resolved" | "canceled";
  resolvedBy: string | null;
  resolution: RequestDecision | null;
  createdAt: string;
  resolvedAt: string | null;
}

export type ApprovalMode = "auto" | "ask";
export type RequestDecision =
  | { type: "allow_once" } | { type: "allow_session" } | { type: "deny"; message?: string }
  | { type: "answer"; values: string[][]; fields?: Record<string, string | string[]> };

export interface SessionConfigState {
  model?: string; mode?: string; thinking?: string;
  models: { id: string; label: string; resolved?: string; effortLevels?: string[] }[];
  modes?: string[]; thinkingLevels?: string[];
  /** The session's tool-approval policy; defaults to auto. */
  approvalMode?: ApprovalMode | undefined;
  approvalStatus?: "pending" | "applied" | "rejected" | undefined;
  approvalError?: string | undefined;
  /** The model that the person selected. The harness may not have accepted it yet (see `configStatus`). */
  desiredModel?: string | undefined;
  /** "pending": the harness did not answer yet. "applied": it accepted `desiredModel`. "rejected": it refused (`configError`). */
  configStatus?: "pending" | "applied" | "rejected" | undefined;
  configError?: string | undefined;
}

/** A model that the account can use (GET /v1/models). `id` is "<provider>/<model>". */
export interface ModelChoice { id: string; provider: string; label: string }
export interface ModelChoices {
  models: ModelChoice[];
  /** The model of a new chat when the person selects none. Null: no model is available. */
  default: string | null;
  /** Why no model is available, and what to do. */
  error?: string;
}

/** The last prompt of a session when it failed. The error is redacted. */
export interface PromptFailure { promptId: string; content: string; error: string; recovery: string; model?: string }

export type Capability =
  | "prompt.image" | "prompt.steer" | "prompt.command"
  | "session.resume" | "session.replay" | "session.configure"
  | "permission" | "question" | "plan.approval"
  | "todo" | "subagent" | "usage.tokens" | "usage.context" | "compaction"
  | "prompt.queue" | "subagent.events" | "config.thinking" | "background_jobs";

export type SessionStatus = "starting" | "idle" | "running" | "paused" | "moving" | "failed" | "archived";
export type Attention = "none" | "approval" | "input" | "review" | "error";

export interface Backend {
  id: string;
  kind: "docker" | "azure";
  /** For example "docker on nq-desktop" or "azure westeurope". */
  label: string;
  state: "online" | "offline";
  detail?: string;
}

/**
 * A computer of the local agent of the person (docs/host-agent.md): `sand host enable` registered it. `online`: the
 * control plane reached its agent now.
 */
export interface Computer {
  id: string;
  name: string;
  platform: "windows" | "darwin" | "linux";
  version: string;
  online: boolean;
  /** The time of the last check of the online state (ISO). Null: no check. */
  checkedAt: string | null;
  /** The time of the last heartbeat of the agent (ISO). Null: none yet. */
  lastSeenAt: string | null;
  createdAt: string;
  /** Why the computer is offline. */
  detail?: string;
  /** The agent has another release than the control plane: run `sand update`, then `sand host enable`, there. */
  outdated?: boolean;
}

export interface SessionSummary {
  id: string;
  title: string;
  project: { id: string; name: string; kind: "personal" | "shared" };
  /** Opaque caller labels, including any client-owned project association. */
  labels?: Record<string, string>;
  repos: string[];
  /** The keys in `repos` that the agent reported (not declared by the owner). Untrusted. */
  reportedRepos?: string[];
  branch?: string;
  /** The harness ID is opaque to the UI. The UI shows `harnessLabel` and never branches on the ID. */
  harness: string;
  harnessLabel: string;
  backend: Backend;
  mode: "chat" | "terminal";
  status: SessionStatus;
  attention: Attention;
  unread: boolean;
  lastText?: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  /** The time of the last checkpoint (docs/session-state.md). No value: no checkpoint yet. */
  savedAt?: number;
  capabilities: Capability[];
  config: SessionConfigState;
  /** The sandbox where the session runs now. No value: the session has no sandbox now. */
  sandboxId?: string;
}

export interface QueuedPrompt { id: string; text: string; intent: "queue" | "steer"; status: "queued" | "processing" }

/** The session totals of the token usage (`usage.ts`). */
export type { Usage } from "./usage.ts";
import type { Usage } from "./usage.ts";

export interface SessionSnapshot {
  session: SessionSummary;
  items: Item[];
  requests: AgentRequest[];
  queue: QueuedPrompt[];
  usage: Usage;
  /** The last prompt, if it failed. Null: no failure. */
  failure: PromptFailure | null;
  lastSeq: number;
}

/** The stream of section 9. A durable event has `seq`. A `draft` frame has no `seq` and has the full text so far. */
export type StreamEvent =
  | { seq: number; type: "item.upsert"; item: Item }
  | { seq: number; type: "request.opened"; request: AgentRequest }
  | { seq: number; type: "request.closed"; requestId: string; outcome: "allowed" | "denied" | "answered" | "canceled" }
  | { seq: number; type: "session.changed"; status: SessionStatus; attention: Attention; backend?: Backend }
  | { seq: number; type: "queue.changed"; queue: QueuedPrompt[] }
  | { seq: number; type: "turn.completed"; promptId?: string; queue: QueuedPrompt[] }
  | { seq: number; type: "usage"; usage: Usage }
  /** Adapter config and owner-selected model/approval settings; merge the stream updates. */
  | { seq: number; type: "config"; config: Partial<SessionConfigState> }
  /** A failed turn: the failure, and the queue after the failed prompt left it. */
  | { seq: number; type: "failure"; failure: PromptFailure; queue: QueuedPrompt[] }
  /** A checkpoint: the session state is safe until this time. */
  | { seq: number; type: "saved"; at: number }
  | { type: "draft"; itemId: string; kind: "assistant_message" | "reasoning"; text: string }
  /** The live status of the session. No `seq`: the control plane sends it after each change and at each connect. */
  | { type: "status"; status: SessionStatus; attention: Attention }
  /** The client is too far behind. Get a new snapshot. The store ignores it; the page loads the snapshot again. */
  | { type: "resync" };

export interface SearchHit {
  sessionId: string;
  sessionTitle: string;
  itemId: string;
  itemKind: Item["kind"];
  /** The text around the match. `[[` and `]]` mark the match. */
  snippet: string;
  at: number;
  ended: boolean;
}

/** A sandbox that can run a chat session. */
export interface SandboxChoice {
  id: string;
  name: string;
  backend: Backend;
  state: string;
  /** The sandbox has a sand-link endpoint (`sand agent <name>`). The control plane can only start a bridge in such a sandbox. */
  reachable: boolean;
  /** The ID of the chat session on this sandbox. A sandbox has one chat session at a time. */
  chatSessionId: string | null;
}

/** A sandbox on the Sandboxes page: the record of the control plane. */
export interface SandboxInfo extends SandboxChoice {
  /** For example "laptop" or "westeurope". */
  location: string;
  /** The control plane made the sandbox (a cloud sandbox), thus it can start, stop, repair, and delete it. */
  owned: boolean;
  /** The sandbox has an agent command: the terminal can open "agent", not only "shell". */
  hasAgent: boolean;
  updatedAt: number;
  /** 0.20.0: when the sandbox was made. A name is not unique: the start time tells two sandboxes of one name apart. */
  createdAt: number;
  /** 0.20.0: the opaque labels of the sandbox. Sand stores, shows and filters them; they have no meaning to Sand. */
  labels: Record<string, string>;
  /** The repositories of the sessions of the sandbox (owner/name). */
  repos: string[];
  /** The harness of a cloud sandbox. Null: not known. "Start fresh" uses it. */
  harness: string | null;
  /**
   * The session through which the page archives or restores the sandbox (`archiveSession`). `archived`: all the
   * sessions of the sandbox are archived, thus the session list shows none of them. Not there: the sandbox has no session.
   */
  archive?: { sessionId: string; archived: boolean };
}

export interface SandboxOverview {
  sandboxes: SandboxInfo[];
  /** The control plane opens terminals (it has a link endpoint). */
  terminals: boolean;
  /** The cloud backend of the control plane. Null: the control plane makes no cloud sandboxes. */
  cloud: { backend: string; image: string; location: string } | null;
}

/** "agent": the agent command of the sandbox. "shell": `bash -l`. */
export type TerminalCommand = "agent" | "shell";

export interface TerminalHandlers {
  onOpen?(): void;
  onData(bytes: Uint8Array): void;
  /** The program in the sandbox stopped. */
  onExit(code: number): void;
  onError(message: string): void;
  /** The connection stopped. After `onExit` or `onError`, or alone when the network failed. */
  onClose(): void;
}

/** One open terminal. The handlers get the output. */
export interface TerminalConnection {
  /** Sends the keys (the input) to the program. */
  send(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

/** The result of a start of the chat bridge. */
export type BridgeStart = { state: "started" | "running" | "connected" } | { state: "failed"; message: string };

/** The answer of `GET /v1/repositories/check`: can the Git login of the person read this repository? */
export interface RepositoryCheck {
  /** The canonical key. */
  repo: string;
  /** The Git host of the control plane for the key. Null: no host serves it. */
  host: string | null;
  login: "ok" | "missing";
  reachable: boolean;
  defaultBranch: string | null;
  /** The repository list of the deployment (docs/repository-approvals.md). Not there: no list. */
  list?: { read: boolean; write: boolean; outside?: "ask" | "deny" } | null;
}

export interface NewSessionInput {
  /** The sandbox of the session. The control plane starts the chat bridge in it. */
  sandboxId?: string;
  /**
   * Make a new cloud sandbox for the session (phase 3d). The answer comes before the sandbox exists; the
   * transcript shows the progress, and the prompt starts when the agent is ready. Not with `sandboxId`.
   */
  newSandbox?: boolean;
  /** Name requested for a newly-created cloud sandbox. */
  sandboxName?: string;
  /**
   * With `newSandbox`: make a Docker sandbox on this computer of the local agent (docs/host-agent.md), not a cloud
   * sandbox. `backendId` is then "docker". The agent clones `repos` as for a cloud sandbox.
   */
  computerId?: string;
  repos: string[];
  /**
   * Ordered project bindings preserve an optional branch override. `ref` (a branch, a tag or a commit ID) is the
   * repository spec of the session API (docs/repositories-design.md); `baseBranch` is its older alias.
   */
  repositoryBindings?: { repo: string; baseBranch?: string; ref?: string }[];
  /** Opaque caller-owned labels attached to the session. */
  labels?: Record<string, string>;
  backendId: string;
  harness: string;
  environment: string;
  prompt: string;
  projectId?: string;
  /** The initial tool approval policy. Omitted: auto. */
  approvalMode?: ApprovalMode;
  /** "<provider>/<model>" from `listModels`. No value: the default of the control plane. */
  model?: string;
}

export interface Account {
  name: string;
  email: string;
  tenant: string;
  agentIdentity: string;
  harnesses: { id: string; label: string; signedIn: boolean }[];
  /** A configured administrator of the control plane. Only an administrator sees the user list. */
  admin: boolean;
}

/** A login of the person to a model provider or a Git host (GET /v1/logins). */
export interface ProviderLogin {
  provider: string;
  kind: "model" | "git";
  host: string | null;
  /** "service": the page does the login. "upload": the CLI does it on the computer of the person. */
  flow: "service" | "upload";
  /** "ok", "none", or a different value when the login must be done again. */
  status: string;
  updatedAt: string | null;
  lastError: string | null;
}

/** The step that the person does in a different tab: open the URL and type the code. */
export interface LoginPrompt {
  url: string;
  code?: string;
  intervalSeconds?: number;
}

/** The answer of the start of a login: a step for the person, or `status: "ok"` when the service completed it at once. */
export type StartedLogin = { status: "ok"; prompt?: undefined; ticket?: undefined } | { status?: undefined; prompt: LoginPrompt; ticket: string };

/** A user of the control plane (GET /v1/admin/users). The e-mail is a label only: nobody verifies it. */
export interface AdminUser {
  objectId: string;
  email: string;
  enabled: boolean;
  admin: boolean;
  source: "configured" | "managed";
  updatedAt: string | null;
}

/** The release of `sand` that this control plane serves (GET /v1/release). */
export interface ReleaseInfo {
  version: string;
  targets: string[];
}

/** A download of the CLI for one target. The address works only for a short time. */
export interface ReleaseDownload {
  address: string;
  /** The origin of the control plane, for `sand install --control`. */
  control: string;
  sha256: string;
}
