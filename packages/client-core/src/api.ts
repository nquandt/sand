// The interface between the pages and the control plane. `MockApi` (web/src/mock/api.ts) and `HttpApi`
// (web/src/runtime/http.ts) implement it. No DOM and no framework code.
import type {
  Account, AdminUser, Backend, BridgeStart, Computer, StartedLogin, ModelChoices, ProviderLogin, ReleaseDownload, ReleaseInfo, NewSessionInput, SandboxChoice, SandboxInfo, SandboxOverview, RequestDecision, SearchHit, SessionSnapshot, SessionSummary,
  ApprovalMode, RepositoryCheck,
  StreamEvent, TerminalCommand, TerminalConnection, TerminalHandlers,
} from "./types.ts";
import type { ActivityPage } from "./activity.ts";
import type { OpenRequest } from "./types.ts";

/**
 * The repositories of the person. `login`: "missing" when the person has no login for the Git host;
 * "none" when the control plane has no Git host.
 */
export interface RepositoryList {
  repositories: string[];
  login: "ok" | "missing" | "none";
  /** The repositories outside the repository list of the deployment (docs/repository-approvals.md, Q4). */
  outsideList?: string[];
}

/** A person's consent for a service app-only call. */
export interface ServiceGrant {
  appId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface ServiceEntry {
  appId: string;
  name: string;
  modes: ("app" | "delegated")[];
  grant: ServiceGrant | null;
}

export interface ServiceList {
  services: ServiceEntry[];
  unlisted: { appId: string; grant: ServiceGrant }[];
}

export type ServiceMode = "app" | "delegated";

/** `archived`: also the archived sessions (the Archived section of the list). */
export interface SessionFilter { backend?: string; project?: string; labels?: Record<string, string>; archived?: boolean }

export interface PromptReceipt {
  id: string;
  status: "queued" | "processing" | "completed" | "failed" | "canceled";
  startedAt: string | null;
  error: string | null;
  createdAt: string;
}

export interface PromptWaitAnswer {
  status: "running" | "done" | "failed" | "cancelled" | "interrupted";
  prompt: PromptReceipt;
  bridge: boolean;
  sessionStatus: "starting" | "idle" | "running" | "paused" | "moving" | "failed" | "archived";
  needsInput?: boolean;
  parked?: boolean;
  requests?: OpenRequest[];
  result?: { text: string | null; model: string | null; usage: { input: number; output: number; cost: number | null } | null; error: string | null };
}

export type NotifyEvent = "needs_input" | "permission" | "escalated" | "turn_failed" | "turn_done";

/** Safe view of the Teams configuration. `url` reports presence only; never the webhook value. */
export interface TeamsNotifySettings {
  configured: boolean;
  url: "set" | "not set";
  host: string | null;
  events: NotifyEvent[];
  text: boolean;
  defaultChannel: boolean;
  lastError: string | null;
}

export interface SandApi {
  listSessions(filter?: SessionFilter): Promise<SessionSummary[]>;
  /** Called when a row of the list changes (the thin `/v1/stream` of section 9). */
  subscribeList(onChange: () => void, filter?: SessionFilter): () => void;
  getSession(id: string): Promise<SessionSnapshot | undefined>;
  /** The session stream. Durable events have `seq`; `draft`, `status`, and `resync` frames do not. */
  subscribe(id: string, after: number, onEvent: (e: StreamEvent) => void): () => void;
  sendPrompt(id: string, text: string, intent: "queue" | "steer"): Promise<void>;
  cancelPrompt(id: string, promptId: string): Promise<void>;
  /** The models that the account can use for a harness. No login: an empty list and `error`. */
  listModels(harness: string): Promise<ModelChoices>;
  /**
   * Select a model for the session. The answer is "pending": the harness accepts or refuses it later, and the
   * stream tells the result (`configStatus` of the config). 400 `model_not_available` for an unknown model.
   */
  configure(id: string, settings: { model: string }): Promise<void>;
  /** Set the session's tool approval policy. The answer remains pending until the bridge acknowledges it. */
  setApprovalMode(id: string, approvalMode: ApprovalMode): Promise<void>;
  /** Queue the failed last prompt again, with a different model if given. 409: it is not the last failed prompt, or a retry exists. */
  retryPrompt(id: string, promptId: string, model?: string): Promise<void>;
  answerRequest(id: string, requestId: string, decision: RequestDecision): Promise<void>;
  interrupt(id: string): Promise<void>;
  pause(id: string): Promise<void>;
  resume(id: string): Promise<void>;
  move(id: string, backendId: string): Promise<void>;
  markRead(id: string): Promise<void>;
  /**
   * Archive or restore a session. The archive of a session with a sandbox archives the sandbox: the list then shows
   * no session of it. A restore, or a start of the sandbox, ends the archive. Nothing is deleted.
   */
  archiveSession(id: string, archived: boolean): Promise<void>;
  searchTranscripts(query: string): Promise<SearchHit[]>;
  createSession(input: NewSessionInput): Promise<{ id: string; bridge?: BridgeStart }>;
  /** Start the chat bridge of a session again, for example after a failure. */
  startBridge(id: string): Promise<BridgeStart>;
  listBackends(): Promise<Backend[]>;
  listSandboxes(): Promise<SandboxChoice[]>;
  /** The Sandboxes page: all sandboxes of the person, and what the control plane can do with them. */
  getSandboxes(): Promise<SandboxOverview>;
  /** Makes a cloud sandbox and prepares it. This can take one minute. */
  createSandbox(input: { name: string; harness?: string }): Promise<void>;
  /**
   * "Start fresh" (0.20.0): a new cloud sandbox with the name, repositories, size, egress and labels of this sandbox,
   * an empty workspace and a new chat session. The old sandbox stays. The answer is the ID of the new session.
   */
  startFresh(sandbox: SandboxInfo): Promise<{ sessionId: string }>;
  /**
   * The activity timeline of a sandbox: the rows with a sequence number above `after`, the oldest first. The rows of a
   * sandbox that a new session makes now come before its record. A control plane with no timeline gives no rows.
   */
  getSandboxActivity(id: string, after?: number): Promise<ActivityPage>;
  /** Starts a cloud sandbox, or repairs a running one with no endpoint. */
  startSandbox(id: string): Promise<void>;
  stopSandbox(id: string): Promise<void>;
  deleteSandbox(id: string): Promise<void>;
  /** Opens a terminal on a sandbox. `cols` and `rows` are the first size. */
  openTerminal(sandboxId: string, command: TerminalCommand, size: { cols: number; rows: number }, handlers: TerminalHandlers): TerminalConnection;
  listProjects(): Promise<{ id: string; name: string; kind: "personal" | "shared" }[]>;
  /** The repositories that a new cloud sandbox can clone, from the Git login of the person. */
  listRepositories(): Promise<RepositoryList>;
  /** Check a typed repository key or URL with the Git login of the person (`GET /v1/repositories/check`). */
  checkRepository(repo: string): Promise<RepositoryCheck>;
  listEnvironments(): Promise<{ id: string; label: string; detail: string }[]>;
  listHarnesses(): Promise<{ id: string; label: string }[]>;
  getAccount(): Promise<Account>;
  /** The allowed services and this person's grants. */
  listServices(): Promise<ServiceList>;
  /** Grant or renew permission for an app-only service. */
  grantService(appId: string): Promise<ServiceGrant>;
  /** Revoke permission, including grants for services no longer configured. */
  revokeService(appId: string): Promise<void>;
  /**
   * The computers of the local agent (docs/host-agent.md), with their online state. `available`: the control plane
   * can have computers. A control plane before the local agent: none.
   */
  listComputers(): Promise<{ available: boolean; computers: Computer[] }>;
  /** Revoke a computer: its token stops at once, and an online agent stops. The sandboxes on it stay. */
  revokeComputer(id: string): Promise<void>;
  getNotifySettings(): Promise<TeamsNotifySettings>;
  putTeamsNotify(input: { url?: string; events?: NotifyEvent[]; text?: boolean }): Promise<TeamsNotifySettings>;
  testTeamsNotify(): Promise<{ status: number }>;
  deleteTeamsNotify(): Promise<TeamsNotifySettings>;
  signOut(): Promise<void>;
  listLogins(): Promise<ProviderLogin[]>;
  /**
   * Starts a login that the service does. Then call pollLogin with the ticket until it gives "ok". `status: "ok"`:
   * the service completed the login with no step of the person (Azure DevOps, from the Entra sign-in).
   */
  startLogin(provider: string): Promise<StartedLogin>;
  pollLogin(provider: string, ticket: string): Promise<"ok" | "pending">;
  /** Administrators only. */
  listUsers(): Promise<AdminUser[]>;
  /** Administrators only. A configured administrator cannot be disabled (403). */
  putUser(objectId: string, input: { email: string; enabled: boolean }): Promise<AdminUser>;
  /** Null when the control plane has no release of the CLI. */
  getRelease(): Promise<ReleaseInfo | null>;
  getDownload(target: string): Promise<ReleaseDownload>;
}

/** An error answer of the control plane. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
