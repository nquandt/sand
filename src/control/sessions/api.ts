/**
 * The session paths of the control plane (docs/ui-architecture.md, sections 7 and 9). Preview.
 *
 * - `/v1/sessions...`, `/v1/stream`, `/v1/search`: the client API for a person.
 * - `/bridge/v1/sessions/{id}/commands` (SSE) and `/bridge/v1/sessions/{id}/events` (POST): the bridge in a sandbox.
 *
 * The control plane gives the sequence numbers. It starts the next prompt of the queue when the session is
 * idle and a bridge is connected. It keeps the result of each command in `command_receipts`.
 */
import { z } from "zod";
import {
  BridgeUpBatch,
  CheckpointManifest,
  type RestorePlan,
  type AgentRequest,
  type RequestDecision,
  CommandBody,
  ConfigureBody,
  CreateSessionBody,
  ImportBody,
  PatchSessionBody,
  PostPromptBody,
  ReadBody,
  ResolveRequestBody,
  SetApprovalModeBody,
  RetryPromptBody,
  parseLabelFilter,
  type BridgeDown,
  type ApprovalMode,
  type BridgeUp,
  type Session,
  type SessionEvent,
  type Prompt,
  SESSION_PROMPT_WAIT_MAX_SECONDS,
  DEFAULT_SESSION_MAX_TIMEOUT_SECONDS,
  DEFAULT_SESSION_MAX_TURNS,
  type SessionEndReason,
  sessionPolicyProblem,
  policyHasRepository,
  type SessionPolicy,
  EscalateRequestBody,
  PERSON_PARENT_ESCALATE_AFTER_SECONDS,
  type QuestionsInput,
  type SessionQuestions,
  type OpenRequest,
} from "../../contract/session.ts";
import { isAgentOwner, SERVICE_EVENT_WAIT_MAX_SECONDS, viaOrigin } from "../../contract/service.ts";
import { Hub, sseResponse, type SessionSignal } from "./hub.ts";
import { TURN_END } from "./reducer.ts";
import { PARKED_INTERRUPT, PolicyWideningError, type PullRequestRecord, type SessionPark, type SessionStore, type TerminalSandbox } from "./store.ts";
import type { ModelList } from "../../contract/models.ts";
import { getHarness } from "../../harness/registry.ts";
import { newSandboxId } from "../../engine/engine.ts";
import { KEEP_ALIVE_MS, KEEP_ALIVE_SWEEP_MS } from "../keep-alive.ts";
import { cleanRepoKey, MAX_REPOS, type RepoRef } from "../../contract/repo.ts";
import { checkRepoSpecs, isCommitRef, isSafeFolder, repoFolder, RepoSpecError, type RepoSpec } from "../../contract/repo-spec.ts";
import { BRIDGE_FEATURE_PARK, NAME_PATTERN } from "../../contract/types.ts";
import { FileOffsetConflict, validFileKey, type SessionFileStore } from "../session-files.ts";
import type { Sealer } from "../seal.ts";

/** The largest `instructions` of a create call, in UTF-8 bytes (docs/agent-host.md, section 11). */
export const MAX_INSTRUCTIONS_BYTES = 32 * 1024;

/** An error with an HTTP status. The control plane makes the JSON answer. */
export class SessionApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function decodePathParameter(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new SessionApiError(400, "invalid", "a path parameter has invalid encoding");
  }
}

/** Normalize form fields into the value lists the adapter consumes, and reject decisions that do not fit. */
function normalizeRequestAnswer(request: AgentRequest, decision: RequestDecision): { decision: RequestDecision } | { reason: string } {
  const approval = request.kind === "permission" || request.kind === "plan";
  if (approval) return decision.type === "answer" ? { reason: `"${request.kind}" requests need allow_once, allow_session, or deny` } : { decision };
  if (decision.type !== "answer") return { reason: `"${request.kind}" requests need an answer` };

  if (request.form) {
    const formFields = request.form.fields;
    const supplied = decision.fields ?? {};
    const unknown = Object.keys(supplied).find((name) => !formFields.some((field) => field.name === name));
    if (unknown) return { reason: `"${unknown}" is not a field of this form` };
    if (decision.values.length !== 0 && decision.values.length !== formFields.length) {
      return { reason: `expected one value list for each of the ${formFields.length} form fields` };
    }
    const values: string[][] = [];
    const fields: Record<string, string | string[]> = {};
    for (let index = 0; index < formFields.length; index++) {
      const field = formFields[index]!;
      const incoming = supplied[field.name] ?? (decision.values.length ? decision.values[index] : undefined);
      const rawValues = incoming === undefined ? [] : Array.isArray(incoming) ? incoming : [incoming];
      if (field.kind === "text" && rawValues.length > 1) return { reason: `field "${field.name}" accepts one text value` };
      const selected: string[] = [];
      for (const raw of rawValues) {
        if (raw.trim() === "") continue;
        if (field.kind === "choice") {
          const option = (field.options ?? []).find((entry) => entry.value.toLowerCase() === raw.toLowerCase() || entry.label.toLowerCase() === raw.toLowerCase());
          if (!option && !field.other) return { reason: `"${raw}" is not an option for field "${field.name}"` };
          selected.push(option?.value ?? raw);
        } else {
          selected.push(raw);
        }
      }
      if (field.required && selected.length === 0) return { reason: `field "${field.name}" needs an answer` };
      if (!field.multi && selected.length > 1) return { reason: `field "${field.name}" accepts one value` };
      values.push(selected);
      if (selected.length > 0) fields[field.name] = field.multi ? selected : selected[0]!;
    }
    return { decision: { type: "answer", values, fields } };
  }

  const questions = request.questions ?? [];
  const count = questions.length || 1;
  let values = decision.values;
  if (decision.fields) {
    const allowed = new Set(questions.flatMap((question, index) => [question.id, String(index + 1)]));
    if (questions.length === 0) allowed.add("1");
    const unknown = Object.keys(decision.fields).find((key) => !allowed.has(key));
    if (unknown) return { reason: `"${unknown}" is not a question ID or number` };
    if (values.length !== 0 && values.length !== count) return { reason: `expected one value list for each of the ${count} questions` };
    values = Array.from({ length: count }, (_, index) => {
      const question = questions[index];
      const value = decision.fields![question?.id ?? String(index + 1)] ?? decision.fields![String(index + 1)];
      return value === undefined ? [] : Array.isArray(value) ? value : [value];
    });
  }
  if (values.length !== count) return { reason: `expected one value list for each of the ${count} question${count === 1 ? "" : "s"}` };
  for (let index = 0; index < count; index++) {
    const answerValues = values[index]!;
    const question = questions[index];
    const options = question?.options ?? request.options ?? [];
    if (question?.optional !== true && !answerValues.some((value) => value.trim() !== "")) return { reason: `question ${index + 1} needs an answer` };
    if (question?.multiSelect !== true && answerValues.filter((value) => value.trim() !== "").length > 1) return { reason: `question ${index + 1} accepts one value` };
    for (const value of answerValues) {
      if (value.trim() !== "" && !options.includes(value) && request.allowOther !== true) {
        return { reason: `"${value}" is not an option for question ${index + 1}` };
      }
    }
  }
  return { decision: { ...decision, values } };
}

export interface SessionUser {
  id: string;
  tenant: string;
  /**
   * A service that acts for the person (docs/service-callers.md): its app ID. It sees and changes only the sessions
   * and sandboxes that it made. Not there: the person, who sees all.
   */
  via?: string | null;
  /** The end of the token of a service (ms). Its streams end then. Not there: no end. */
  until?: number | null;
  /** The service calls with an app-only token: it needs a grant of the person. */
  app?: boolean;
  /**
   * An agent host (docs/agent-host.md): `id` is the agent owner (`agent:<identity>`) and `via` the host. The actor is
   * who acts (x-sand-actor); the host authorized it, sand records it. Also set when the host acts for a person (R-7):
   * then `id` is the person.
   */
  host?: { actor: string | null; actorName: string | null };
  /**
   * The chain of services of an agent host call with `x-via` (docs/agent-host.md, section 15): principals, the origin
   * first and the host last. The session keeps it (`viaChain`).
   */
  chain?: string[];
  /**
   * R-7: an agent host acts for the person (a carrier). The app ID of the service whose grant of the person holds: the
   * first service of `chain`. The carrier sees only the sessions of this origin.
   */
  origin?: string;
}

/** Who acts: the actor of an agent host, else the user. */
const actorOf = (user: SessionUser): string => user.host?.actor ?? user.id;
/** An owner as a principal: `user:<oid>`, or the agent owner (`agent:<identity>`) as it is. */
const principalOf = (owner: string): string => (isAgentOwner(owner) ? owner : `user:${owner}`);
/**
 * E6: who acts in an audit record of a request (platform ADR 0015, decision 6): the actor of an agent host, else the
 * service (`via`), else the person.
 */
const auditActorOf = (user: SessionUser): string => user.host?.actor ?? (user.via ? `service:${user.via}` : principalOf(user.id));
/** The source of a prompt: `host:<appId>` for an agent host; else the default of the store. */
const sourceOf = (user: SessionUser): string | undefined => (user.host && user.via ? `host:${user.via}` : undefined);

/**
 * E6 (docs/elicitation.md, section 3.4): the question setting of a create (`current` null) or a PATCH. Not given: the
 * route stays, or for a new session `parent` for a service or an agent host and `human` for a person. A person that
 * makes its session `parent` (the CLI of `sand new --prompt`) escalates after 30 minutes; a service sets its own time.
 */
function questionsFor(user: SessionUser, input: QuestionsInput | undefined, approvalMode: ApprovalMode, current: SessionQuestions | null): SessionQuestions {
  const route = input?.route ?? current?.route ?? (user.via ? "parent" : "human");
  if (route === "human" && isAgentOwner(user.id)) {
    throw new SessionApiError(400, "invalid", '"questions.route": "human" needs a person as the owner; an agent owner has none');
  }
  if (route === "off" && approvalMode === "ask") {
    throw new SessionApiError(400, "invalid", '"questions.route": "off" with the approval mode "ask": nobody would answer the approvals');
  }
  let escalateAfterSeconds: number | null;
  if (input?.escalateAfterSeconds !== undefined) {
    if (input.escalateAfterSeconds !== null && route !== "parent") throw new SessionApiError(400, "invalid", '"questions.escalateAfterSeconds" needs the route "parent"');
    escalateAfterSeconds = input.escalateAfterSeconds;
  } else if (route !== "parent") escalateAfterSeconds = null;
  else if (current?.route === "parent") escalateAfterSeconds = current.escalateAfterSeconds;
  else escalateAfterSeconds = user.via ? null : PERSON_PARENT_ESCALATE_AFTER_SECONDS;
  return { route, escalateAfterSeconds, parent: current ? current.parent : user.via ? `service:${user.via}` : principalOf(user.id) };
}

/**
 * E6, the answer matrix of docs/elicitation.md (section 3.7): a service or an agent host (`via`; the session is its own,
 * else the caller got 404) answers, escalates and approves only in the route `parent`. The owner always may.
 */
function checkParentRoute(user: SessionUser, session: Session, what: string): void {
  const route = session.questions?.route ?? "human";
  if (user.via && route !== "parent") {
    throw new SessionApiError(403, "not_parent_route", `the question route of this session is "${route}": only the owner may ${what}`);
  }
}

/**
 * S7: true when the session of this caller needs a policy with "git" and "repositories": an app-only service or an
 * agent host that acts for a person. A person, a delegated token of a service and an agent owner: optional.
 */
const needsRunPolicy = (user: SessionUser): boolean => !isAgentOwner(user.id) && (user.app === true || user.host !== undefined);
/**
 * S7, the window of platform ADR 0015 ("each product takes the old name and the new one for one minor release"): since
 * 0.32.0 an app-only service (mode `app`) that leaves the policy out still gets its session, with the audit record
 * `session.policy_missing` and the header `x-sand-deprecation: policy-required-next-minor`. The window goes on in
 * 0.33.0 (Orchestra does not send the policy yet); the release that ends it sets this to true (then 400
 * `policy_required`) and removes the header and the record. An agent host that acts for a person has no window.
 */
export const APP_RUN_POLICY_REQUIRED = false;
/** S7: the value of `x-sand-deprecation` in the window. */
export const RUN_POLICY_DEPRECATION = "policy-required-next-minor";
/** S7: true when this caller is in the window: a missing policy is a warning, not a 400. */
const inRunPolicyWindow = (user: SessionUser): boolean => user.app === true && user.host === undefined && !APP_RUN_POLICY_REQUIRED;
const RUN_POLICY_REQUIRED =
  'a session that a service or an agent host makes for a person needs "policy" with "git" and "repositories" (the repositories that the run may use); docs/service-callers.md';

/**
 * An open stream of a person, or of a service for the person (`via`). `origin`: the service whose grant a carrier
 * acts on (R-7). A revoke or a removed person ends it.
 */
interface OpenStream {
  via: string | null;
  origin: string | null;
  close: () => void;
}

/** The key of the receipt of a new session: the person, and the service that acts for the person. */
const newKey = (user: SessionUser) => (user.via ? `new:${user.id}:${user.via}` : `new:${user.id}`);

export interface SessionApiOptions {
  /** The time between two `heartbeat` frames. Default 15 s. */
  heartbeatMs?: number;
  /** A client that is more events behind than this gets `resync`, not the events. Default 5000. */
  resyncGap?: number;
  /** Scan interval for processing prompts whose bridge is gone. Default 5 s because the store query scans prompts. */
  recoveryIntervalMs?: number;
  /** How long to retry a processing prompt before marking it interrupted. Default 5 minutes. */
  bridgeRecoveryLimitMs?: number;
  /** The delay between bridge start attempts. Default 15 s. */
  bridgeRetryMs?: number;
  /** The sandboxes of a person. The list paths make a `terminal` session for each (phase 1, step 7). */
  sandboxes?: (userId: string) => Promise<TerminalSandbox[]>;
  /**
   * Start the chat bridge of a session in its sandbox. It gives the state ("started" or "running"), or throws.
   * Not there: the control plane cannot start a bridge, and the CLI does it (`sand chat`).
   */
  startBridge?: (userId: string, session: Session) => Promise<string>;
  /**
   * The bridge of the release of this control plane. When a connected bridge is older and its image can run the new
   * one, the session updates its bridge at the next safe point (docs/sandbox-updates-and-names.md, part 2). Null or
   * not there: no update.
   */
  bridgeRelease?: () => Promise<{ version: string; minImage: number } | null>;
  /**
   * The image roll (docs/sandbox-updates-and-names.md, part 2, second row). `recipe`: the image recipe of this
   * control plane. `due`: the sandbox can get new compute on the current image (a cloud sandbox with no image of its
   * own and no hold). `roll`: retire the sandbox and make new compute; the new bridge restores the session.
   */
  imageRoll?: {
    recipe: number;
    due: (userId: string, sandboxId: string) => Promise<boolean>;
    roll: (userId: string, sandboxId: string) => Promise<void>;
  };
  /** The time between two update tries of one session for the same version. Default: 1 hour. */
  bridgeUpdateRetryMs?: number;
  /** The time for the new bridge to connect after an update. Default: 3 minutes. */
  bridgeUpdateWaitMs?: number;
  /**
   * 0.9.3: the models that a person can select for a harness (`GET /v1/models`). Null or not there: the control
   * plane knows no list, and it does not check the model.
   */
  models?: (userId: string, harness: string) => Promise<ModelList | null>;
  /**
   * Whether a service may still act for the person (`via`): still allowed, the grant holds (app-only), the person is
   * admitted (docs/service-callers.md). `origin`: the app ID of the first service of the chain of the session (R-7):
   * for an agent host that acts for the person, the grant of the origin holds. A stream checks it after it is tracked;
   * a bridge of a session of a service checks it when it connects. Not there: always.
   */
  serviceAllowed?: (userId: string, via: string, app: boolean | null, origin?: string | null) => Promise<boolean>;
  /** The backend kind to keep alive, and the control-plane request for its sandbox. */
  keepAliveBackend?: string;
  keepAlive?: (userId: string, sandboxId: string) => Promise<void>;
  /** Overrides for deterministic scheduler tests. */
  keepAliveIntervalMs?: number;
  keepAliveSweepIntervalMs?: number;
  keepAliveNow?: () => number;
  /** The files of the sessions outside the sandboxes (docs/session-state.md). Not there: `PUT .../files` gives 501. */
  files?: SessionFileStore;
  /** The most bytes of files that one session can keep. Default 2 GiB. */
  filesMaxBytes?: number;
  /** Seals the secret workspace files (the area `sealed`). Not there: `PUT .../files` of a sealed file gives 501. */
  sealer?: Sealer;
  /**
   * S5: the clock of the limits (ms). Not there: the clock of the store (`store.now`), thus a test sets one clock.
   */
  now?: () => number;
  /** S5: the largest `limits.timeoutSeconds` (SAND_SESSION_MAX_TIMEOUT_SECONDS). Default 24 hours. */
  maxTimeoutSeconds?: number;
  /** S5: the largest `limits.maxTurns` (SAND_SESSION_MAX_TURNS). Default 1000. */
  maxTurns?: number;
  /**
   * S5: the timer of the next deadline. It calls `fire` after `delayMs` and gives a cancel function. Not there:
   * `setTimeout`. A test gives a fake and calls `enforceLimits` itself.
   */
  limitTimer?: (delayMs: number, fire: () => void) => () => void;
  /** S5: write an audit record (the end of a session at a limit). Not there: no record. */
  audit?: (entry: { actor: string; action: string; detail: Record<string, unknown>; via: string | null }) => Promise<void>;
}

/** S5: the longest wait of the deadline timer; it is set again then (a far deadline, or a step of the clock). */
const MAX_LIMIT_TIMER_MS = 60 * 60_000;
/** S5: the wait before the next check of the deadlines after a failed check. */
const LIMIT_RETRY_MS = 60_000;

/**
 * What the service can do with the sandboxes of the person of one request (phase 3d). The service makes it for
 * each request, because it needs the caller and the address of the control plane.
 */
export interface SandboxHost {
  /** The kind of the cloud backend. Null: the service makes no cloud sandboxes. */
  cloudBackend: string | null;
  /**
   * Make and prepare a cloud sandbox. The prepare clones the repositories into /workspace, then starts the bridge
   * of the chat session of the sandbox. `progress` adds a line to the transcript.
   */
  newSandbox(input: {
    sandboxId: string;
    name: string;
    harness: string;
    /** The checked specs (docs/repositories-design.md, slice R1), in order. */
    repos: RepoSpec[];
    /** Start fresh (0.20.0): the ID of the sandbox whose size, egress, labels and image the new sandbox gets. */
    from?: string;
    /** Opaque labels of the new sandbox. With `from`, they replace its labels. */
    labels?: Record<string, string>;
    /** The feed selection of the new sandbox (docs/package-feeds.md). With `from`, it replaces its selection. */
    feeds?: { names: string[]; defaults: boolean };
    progress: (text: string, level: "info" | "error") => Promise<void>;
    /** The `mcp` of the create call: the sandbox layer of MCP servers (docs/mcp.md). Checked by `checkMcp` first. */
    mcp?: unknown;
    /** The `instructions` of the create call: extra instructions for the harness, kept with the sandbox. */
    instructions?: string;
  }): Promise<{ endpoint: string | null }>;
  /**
   * Check the `mcp` of a create call before the session exists: the shape and rules of `POST /v1/sandboxes`
   * (docs/mcp.md). It throws a 400 error.
   */
  checkMcp?(value: unknown): void;
  /** Check a feed selection before the session exists: each name must be in the catalog. It throws a 400 error. */
  checkFeeds?(selection: { names: string[]; defaults: boolean }): void;
  /**
   * Why a new sandbox cannot clone this repository key (no Git host of the control plane serves it, or an Azure DevOps
   * organization that is not configured). Null: the control plane can clone it.
   */
  cloneProblem(repo: string): string | null;
  /**
   * Why the repository list of the deployment refuses a clone of this key at creation
   * (docs/repository-approvals.md, section 4). `runPolicy`: the new sandbox gets `policy.repositories`, thus no person
   * can approve a key outside the list. Null or not there: the list permits it, or there is no list.
   */
  repoListProblem?(repo: string, runPolicy: boolean): { code: string; message: string } | null;
  /**
   * R-7 (docs/agent-host.md, section 15): why the owner cannot pay for a new session with a sandbox and this policy
   * (no model login; no Git login for a host of the repositories), or null. Not there: no check. The owner's logins
   * only: never those of the agent.
   */
  loginProblem?(policy: SessionPolicy | null): Promise<string | null>;
  /** Start a stopped cloud sandbox and prepare it. The prepare starts the bridge again. */
  startSandbox(sandboxId: string): Promise<void>;
  /**
   * Make new compute for a cloud sandbox that has none (retired) or that is lost, with the same sandbox ID, and
   * prepare it. The new bridge restores the last checkpoint of the session (docs/session-state.md, section 5).
   * Compute that exists stays: the answer is false.
   */
  recreateSandbox?(input: { sandboxId: string; harness: string; progress: (text: string, level: "info" | "error") => Promise<void> }): Promise<boolean>;
  /** E8a: stop a cloud sandbox (the disk stays) after a park. Not there: the sandbox stays on (Azure suspends it later). */
  stopSandbox?(sandboxId: string): Promise<void>;
  /**
   * Why the person cannot make a sandbox on this computer of the local agent (docs/host-agent.md, section 7): no such
   * computer, or it is revoked. Null: it can. Not there: the service has no computers.
   */
  computerProblem?(computerId: string): Promise<string | null>;
  /** Make a Docker sandbox on a computer of the local agent and connect it. The session API starts the bridge after. */
  computerSandbox?(input: {
    sandboxId: string;
    name: string;
    harness: string;
    computer: string;
    repos?: RepoSpec[];
    instructions?: string;
    labels?: Record<string, string>;
    /** An image of the list of the agent; the agent checks it. */
    image?: string;
  }): Promise<{ endpoint: string | null }>;
}

/** The new sandbox of a session: known before the sandbox exists. `computer`: on a computer of the local agent. */
type SandboxPlan = { sandboxId: string; name: string; from?: string; labels?: Record<string, string>; feeds?: { names: string[]; defaults: boolean }; computer?: string; image?: string };

/** The answer about the bridge after a start. */
export type BridgeStart = { state: "started" | "running" | "connected" } | { state: "failed"; message: string };

/** The number of items in a snapshot. Older items come from `/items?before=`. */
const SNAPSHOT_ITEMS = 200;

const MAX_PENDING_COMMANDS = 4096;

/** E8a: the longest wait for the park of a bridge (a checkpoint of the workspace, then the stop of the harness). */
const PARK_WAIT_MS = 180_000;

/** The largest part of a file in one `PUT .../files`. */
const MAX_FILE_PART = 8 * 1024 * 1024;

/** The largest secret workspace file. A sealed file goes in one part. */
export const MAX_SEALED_FILE = 1024 * 1024;

export class SessionApi {
  readonly hub = new Hub();
  /** The work that a request or a bridge starts and does not wait for (see `later`). */
  private readonly background = new Set<Promise<unknown>>();
  private readonly heartbeatMs: number;
  private readonly resyncGap: number;
  private readonly recoveryIntervalMs: number;
  private readonly bridgeRecoveryLimitMs: number;
  private readonly bridgeRetryMs: number;
  private readonly recoveryTimer: ReturnType<typeof setInterval>;
  private readonly recoverySince = new Map<string, number>();
  private readonly recoveryAttempt = new Map<string, number>();
  private readonly recoveryInFlight = new Set<string>();
  private recoveryRunning = false;
  private keepAliveTimer: ReturnType<typeof setInterval> | undefined;
  private readonly keepAliveBackend: string | undefined;
  private readonly keepAlive: SessionApiOptions["keepAlive"];
  private readonly keepAliveIntervalMs: number;
  private readonly keepAliveSweepIntervalMs: number;
  private readonly keepAliveNow: () => number;
  private keepAliveRunning = false;
  private recoveryStopped = false;
  private readonly sandboxes: SessionApiOptions["sandboxes"];
  private readonly startBridgeIn: SessionApiOptions["startBridge"];
  private readonly bridgeRelease: SessionApiOptions["bridgeRelease"];
  private readonly imageRoll: SessionApiOptions["imageRoll"];
  /** The version and the image that each connected bridge said in its hello. */
  private readonly bridgeInfo = new Map<string, { version: string | null; image: number | null; features: string[] }>();
  /** E8a: the sessions whose park runs now: an answer goes to the store only (the harness is about to stop). */
  private readonly parking = new Set<string>();
  /** The last update try of each session: the target version and the time. */
  private readonly bridgeUpdates = new Map<string, { version: string; at: number }>();
  private readonly bridgeUpdateRetryMs: number;
  private readonly bridgeUpdateWaitMs: number;
  private readonly models: SessionApiOptions["models"];
  private readonly serviceAllowed: SessionApiOptions["serviceAllowed"];
  private readonly files: SessionFileStore | undefined;
  private readonly filesMaxBytes: number;
  private readonly sealer: Sealer | undefined;
  /** The size of each kept file, by session. The API reads the list one time for each session. */
  private readonly fileSizes = new Map<string, Map<string, number>>();
  /** The commands that went to a bridge and have no result yet, by command ID. */
  private readonly pending = new Map<string, { sessionId: string; type: BridgeDown["type"]; promptId?: string; model?: string; approvalMode?: ApprovalMode; process?: number }>();
  /** The callers that wait for the result of one bridge command (the release of a move). */
  private readonly waiters = new Map<string, (result: { ok: boolean; error?: string }) => void>();
  /** The sandboxes that the API starts now for a prompt. A second prompt does not start the sandbox again. */
  private readonly waking = new Set<string>();
  /** The open client streams, by person (lower case). */
  private readonly streams = new Map<string, Set<OpenStream>>();
  private readonly serviceWaiters = new Map<string, Set<() => void>>();
  private readonly clock: () => number;
  private readonly maxTimeoutSeconds: number;
  private readonly maxTurns: number;
  private readonly limitTimer: NonNullable<SessionApiOptions["limitTimer"]>;
  private readonly audit: SessionApiOptions["audit"];
  private cancelLimitTimer: (() => void) | undefined;
  private limitsRunning: Promise<void> | null = null;
  private limitsAgain = false;
  /**
   * S5: the first check of the deadlines at the start: a deadline that passed while the control plane was down ends
   * its session now, and the timer is set to the next one.
   */
  readonly limitsStarted: Promise<void>;

  constructor(
    readonly store: SessionStore,
    options: SessionApiOptions = {},
  ) {
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.resyncGap = options.resyncGap ?? 5000;
    this.recoveryIntervalMs = options.recoveryIntervalMs ?? 5_000;
    this.bridgeRecoveryLimitMs = options.bridgeRecoveryLimitMs ?? 5 * 60_000;
    this.bridgeRetryMs = options.bridgeRetryMs ?? 15_000;
    this.sandboxes = options.sandboxes;
    this.startBridgeIn = options.startBridge;
    this.bridgeRelease = options.bridgeRelease;
    this.imageRoll = options.imageRoll;
    this.bridgeUpdateRetryMs = options.bridgeUpdateRetryMs ?? 60 * 60_000;
    this.bridgeUpdateWaitMs = options.bridgeUpdateWaitMs ?? 3 * 60_000;
    this.models = options.models;
    this.serviceAllowed = options.serviceAllowed;
    this.files = options.files;
    this.filesMaxBytes = options.filesMaxBytes ?? 2 * 1024 ** 3;
    this.sealer = options.sealer;
    this.keepAliveBackend = options.keepAliveBackend;
    this.keepAlive = options.keepAlive;
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? KEEP_ALIVE_MS;
    this.keepAliveSweepIntervalMs = options.keepAliveSweepIntervalMs ?? KEEP_ALIVE_SWEEP_MS;
    this.keepAliveNow = options.keepAliveNow ?? Date.now;
    if (this.keepAlive && this.keepAliveBackend) {
      this.keepAliveTimer = setInterval(() => void this.keepActiveCloudSandboxes(), this.keepAliveSweepIntervalMs);
      this.keepAliveTimer.unref?.();
      void this.keepActiveCloudSandboxes();
    }
    this.recoveryTimer = setInterval(() => void this.recoverProcessing(), this.recoveryIntervalMs);
    this.recoveryTimer.unref?.();
    void this.recoverProcessing();
    this.clock = options.now ?? (() => Date.parse(this.store.now()));
    this.maxTimeoutSeconds = options.maxTimeoutSeconds ?? DEFAULT_SESSION_MAX_TIMEOUT_SECONDS;
    this.maxTurns = options.maxTurns ?? DEFAULT_SESSION_MAX_TURNS;
    this.audit = options.audit;
    this.limitTimer = options.limitTimer ?? ((delayMs, fire) => {
      const timer = setTimeout(fire, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
    this.limitsStarted = this.enforceLimits();
  }

  /** Run `work` in the background: the caller does not wait for it. `settled` waits for it. */
  private later(work: Promise<unknown>): void {
    this.background.add(work);
    void work.finally(() => this.background.delete(work));
  }

  /**
   * Resolves when the work in the background is done, also the work that it started meanwhile: a sandbox to make,
   * wake, revive or stop, a bridge to start again or to update, an image roll. Not the periodic checks. For tests.
   */
  async settled(): Promise<void> {
    while (this.background.size) await Promise.allSettled([...this.background]);
  }

  /** Stop the periodic recovery and keep-alive checks when the control plane shuts down. */
  stopRecovery(): void {
    this.recoveryStopped = true;
    clearInterval(this.recoveryTimer);
    clearInterval(this.keepAliveTimer);
    this.cancelLimitTimer?.();
    this.cancelLimitTimer = undefined;
  }

  // ---------------------------------------------------------------- S5: the deadline and the turn limit; E6: escalations

  /**
   * End each session whose deadline passed, escalate each open request of a `parent` session whose escalate time passed
   * (E6), then set the timer to the next of the two. The due times are in the store, thus a restart of the control
   * plane loses none: the start calls this (`limitsStarted`). Calls that come while one runs make one more run after it.
   */
  enforceLimits(): Promise<void> {
    if (this.limitsRunning) {
      this.limitsAgain = true;
      return this.limitsRunning;
    }
    const run = async () => {
      do {
        this.limitsAgain = false;
        try {
          const now = new Date(this.clock()).toISOString();
          for (const id of await this.store.dueDeadlines(now)) await this.endAtLimit(id, "deadline");
          for (const due of await this.store.dueEscalations(now)) await this.escalateByTimer(due);
          await this.armLimitTimer();
        } catch (error) {
          // For example a database handoff: try again in a minute.
          console.error("the check of the session deadlines and escalations failed:", message(error));
          this.setLimitTimer(LIMIT_RETRY_MS);
        }
      } while (this.limitsAgain && !this.recoveryStopped);
    };
    this.limitsRunning = run().finally(() => (this.limitsRunning = null));
    return this.limitsRunning;
  }

  /** Set the timer to the next deadline or escalation (at most an hour ahead; it is set again then). */
  private async armLimitTimer(): Promise<void> {
    if (this.recoveryStopped) return;
    const times = [await this.store.nextDeadline(), await this.store.nextEscalation()].filter((at): at is string => at !== null);
    this.cancelLimitTimer?.();
    this.cancelLimitTimer = undefined;
    if (times.length === 0 || this.recoveryStopped) return;
    const next = Math.min(...times.map((at) => Date.parse(at)));
    this.setLimitTimer(Math.min(Math.max(0, next - this.clock()), MAX_LIMIT_TIMER_MS));
  }

  /**
   * E6: the parent did not answer in `escalateAfterSeconds`: the request goes to the owner, with the note "the caller did
   * not answer", the event `request.escalated` and the audit record `request.escalate` (actor `system:sand`).
   */
  private async escalateByTimer(due: { sessionId: string; requestId: string; ownerUserId: string; via: string | null }): Promise<void> {
    const escalated = await this.store.escalateRequest(due.sessionId, due.requestId, { actor: "control", by: "timer", note: "the caller did not answer" });
    if (!escalated) return;
    await this.changed(due.sessionId, escalated.events);
    await this.auditRequest("request.escalate", "system:sand", due.via, {
      owner: principalOf(due.ownerUserId), approver: null, sessionId: due.sessionId, requestId: due.requestId, kind: escalated.kind, by: "timer", outcome: "ok",
    });
  }

  /**
   * E6: the audit record of an answer or an escalation (docs/elicitation.md, section 3.7). Until ID-5 changes the audit
   * table, the owner, the approver and the outcome are in `detail`. Never an answer value, a question text or a note.
   */
  private async auditRequest(action: "request.answer" | "request.escalate", actor: string, via: string | null, detail: Record<string, unknown>): Promise<void> {
    await this.audit?.({ actor, action, detail, via })
      .catch((error) => console.error(`the audit record ${action} of session ${String(detail.sessionId)} failed: ${message(error)}`));
  }

  private setLimitTimer(delayMs: number): void {
    this.cancelLimitTimer?.();
    this.cancelLimitTimer = undefined;
    if (this.recoveryStopped) return;
    this.cancelLimitTimer = this.limitTimer(delayMs, () => {
      this.cancelLimitTimer = undefined;
      void this.enforceLimits();
    });
  }

  /**
   * A model request of the agent of a sandbox, through the gateway (docs/control-plane.md, "Session deadline and turn
   * limit"). The chat session of the sandbox counts it. Null: the request may go. A reason: the session ended (now, or
   * before), and the gateway refuses the request.
   */
  async modelTurn(userId: string, sandboxId: string): Promise<{ reason: SessionEndReason } | null> {
    const id = await this.store.limitedSessionOnSandbox(userId, sandboxId);
    if (!id) return null;
    const turn = await this.store.countModelTurn(id, new Date(this.clock()).toISOString());
    if (turn.state === "ok") return null;
    if (turn.state === "limit") await this.endAtLimit(id, turn.reason);
    return { reason: turn.reason };
  }

  /**
   * End a session at a limit: cancel its prompts and archive it (the store, one transaction), send the interrupt to
   * the running turn, tell the streams, and write the audit record. A session that ended before: nothing.
   */
  private async endAtLimit(id: string, reason: SessionEndReason): Promise<void> {
    const bridge = this.hub.hasBridge(id);
    // No bridge: the harness that ran the turn gets the interrupt when it connects again (pendingBridgeInterrupt).
    const process = bridge ? undefined : ((await this.store.bridgeProcess(id)) ?? undefined);
    const text = reason === "deadline"
      ? "The session reached its deadline (limits.timeoutSeconds). The control plane interrupted the running turn and ended the session."
      : "The agent reached the turn limit of the session (limits.maxTurns). The control plane interrupted the running turn and ended the session.";
    const ended = await this.store.endSession(id, reason, text, process);
    if (!ended) return;
    if (ended.promptId && this.hub.hasBridge(id)) {
      const commandId = newCommandId();
      if (this.hub.sendBridge(id, { type: "turn.interrupt", commandId })) this.rememberPending(commandId, { sessionId: id, type: "turn.interrupt", promptId: ended.promptId });
    }
    await this.changed(id, ended.events);
    for (const other of ended.others) await this.changed(other, [], true);
    if (this.audit) {
      await this.audit({
        actor: "service:session-limits",
        action: "session.ended",
        detail: { sessionId: id, owner: ended.ownerUserId, reason, ...ended.limits, ...(ended.promptId ? { promptId: ended.promptId } : {}) },
        via: ended.via,
      }).catch((error) => console.error(`the audit record of the end of session ${id} failed: ${message(error)}`));
    }
  }

  /** A service that acts for the person may still do so. The person: always. */
  private async allowed(user: SessionUser): Promise<boolean> {
    if (!user.via || !this.serviceAllowed) return true;
    return this.serviceAllowed(user.id, user.via, user.app ?? null, user.origin ?? null);
  }

  /** The caller that a session of a service stands for, with no request: its owner, its service and its origin. */
  private sessionUser(session: Session): SessionUser {
    const origin = isAgentOwner(session.ownerUserId) ? null : viaOrigin(session.viaChain);
    return { id: session.ownerUserId, tenant: "", ...(session.via ? { via: session.via } : {}), ...(origin ? { origin } : {}) };
  }
  private async recoverProcessing(): Promise<void> {
    if (this.recoveryStopped || this.recoveryRunning) return;
    this.recoveryRunning = true;
    try {
      const ids = await this.store.processingSessionIds();
      const active = new Set(ids);
      for (const id of this.recoverySince.keys()) if (!active.has(id)) this.forgetRecovery(id);
      for (const id of ids) {
        if (this.hub.hasBridge(id)) {
          this.forgetRecovery(id);
          continue;
        }
        const now = Date.now();
        const [session, prompt] = await Promise.all([this.store.sessionById(id), this.store.processingPrompt(id)]);
        if (!session || !prompt) {
          this.forgetRecovery(id);
          continue;
        }
        let missingSince = this.recoverySince.get(id);
        if (missingSince === undefined) {
          const recovery = await this.store.beginBridgeRecovery(id, prompt.id);
          if (recovery.events.length) await this.changed(id, recovery.events);
          missingSince = recovery.startedAt;
          this.recoverySince.set(id, missingSince);
        }
        if (this.hub.hasBridge(id)) {
          this.forgetRecovery(id);
          continue;
        }
        if (now - missingSince >= this.bridgeRecoveryLimitMs) {
          const minutes = Math.max(1, Math.ceil(this.bridgeRecoveryLimitMs / 60_000));
          const events = await this.store.interruptProcessingPrompt(
            id,
            prompt.id,
            "bridge_lost",
            `The chat bridge did not reconnect within ${minutes} minutes. The running prompt was interrupted; its work may be incomplete.`,
          );
          if (events.length) await this.changed(id, events);
          this.forgetRecovery(id);
          continue;
        }
        if (!this.startBridgeIn || this.recoveryInFlight.has(id) || now - (this.recoveryAttempt.get(id) ?? 0) < this.bridgeRetryMs) continue;
        this.recoveryAttempt.set(id, now);
        this.recoveryInFlight.add(id);
        const user = this.sessionUser(session);
        this.later(this.restartBridge(id, user, session).finally(() => this.recoveryInFlight.delete(id)));
      }
    } catch (error) {
      console.error("session bridge recovery failed:", message(error));
    } finally {
      this.recoveryRunning = false;
    }
  }

  private async keepActiveCloudSandboxes(): Promise<void> {
    const keepAlive = this.keepAlive;
    const backend = this.keepAliveBackend;
    if (this.recoveryStopped || this.keepAliveRunning || !keepAlive || !backend) return;
    this.keepAliveRunning = true;
    const due: { userId: string; sandboxId: string }[] = [];
    try {
      const active = await this.store.activeCloudSandboxes(backend);
      for (const target of active) {
        try {
          const claimed = await this.store.claimCloudSandboxKeepAlive(
            target.userId,
            target.sandboxId,
            backend,
            this.keepAliveNow(),
            this.keepAliveIntervalMs,
          );
          if (claimed) due.push(target);
        } catch (error) {
          console.error(`session sandbox keep-alive claim for ${target.sandboxId} failed: ${message(error)}`);
        }
      }
    } catch (error) {
      console.error("session sandbox keep-alive sweep failed:", message(error));
    } finally {
      this.keepAliveRunning = false;
    }
    for (const { userId, sandboxId } of due) {
      void keepAlive(userId, sandboxId).catch((error) =>
        console.error(`session sandbox keep-alive request for ${sandboxId} failed: ${message(error)}`),
      );
    }
  }

  private async restartBridge(id: string, user: SessionUser, session: Session): Promise<void> {
    try {
      const result = await this.startBridge(user, session);
      if (result.state === "failed") console.error(`session ${id} bridge recovery failed: ${result.message}`);
    } catch (error) {
      console.error(`session ${id} bridge recovery failed: ${message(error)}`);
    }
  }

  private forgetRecovery(id: string): void {
    this.recoverySince.delete(id);
    this.recoveryAttempt.delete(id);
    this.recoveryInFlight.delete(id);
  }

  private async interruptLostPrompt(id: string, promptId: string, message: string, interruptHarnessProcess?: number): Promise<void> {
    const events = await this.store.interruptProcessingPrompt(id, promptId, "bridge_lost", message, interruptHarnessProcess);
    if (events.length) await this.changed(id, events);
  }


  /**
   * Make the `terminal` sessions equal to the sandbox records, before a list. A sandbox record that changes
   * between two lists shows in the list stream only at the next list. [limitation of the preview]
   */
  private async syncTerminals(user: SessionUser): Promise<void> {
    if (!this.sandboxes || user.via) return;
    const changed = await this.store.syncTerminals(user.id, user.tenant, await this.sandboxes(user.id));
    for (const id of changed) await this.changed(id, []);
  }

  // ---------------------------------------------------------------- the client API

  /** The paths under `/v1` for a person. Null: not a session path. */
  async client(request: Request, url: URL, parts: string[], user: SessionUser, host?: SandboxHost): Promise<Response | null> {
    const method = request.method;
    const [, area, rawId, action, rawSub, extra] = parts;
    if (user.via && area !== "sessions") throw new SessionApiError(403, "forbidden", "a service cannot use this path");
    if (area === "search" && method === "GET" && !rawId) return this.search(url, user);
    if (area === "stream" && method === "GET" && !rawId) return this.listStream(user, labelFilter(url));
    if (area !== "sessions") return null;
    const id = rawId === undefined ? undefined : decodePathParameter(rawId);
    const sub = rawSub === undefined ? undefined : decodePathParameter(rawSub);

    if (!id) {
      if (method === "GET") return this.list(url, user);
      if (method === "POST") return this.create(request, user, host);
      return null;
    }
    if (id === "import" && !action && method === "POST") {
      if (user.via) throw new SessionApiError(403, "forbidden", "a service cannot import a session");
      return this.import(request, user);
    }

    const session = await this.store.getSession(user.id, id);
    // A service sees only the sessions that it made; a host that acts for a person, only those of the same origin (R-7).
    if (!session || (user.via && session.via !== user.via) || (user.origin && viaOrigin(session.viaChain) !== user.origin)) {
      throw new SessionApiError(404, "not_found", "no such session");
    }
    // An agent host: each actor that changes the session is a participant with the role `actor` (docs/agent-host.md).
    if (user.host?.actor && method !== "GET") await this.store.addActor(id, user.host.actor);

    if (!action) {
      if (method === "GET") return Response.json(await this.snapshot(session));
      if (method === "PATCH") {
        const patch = await parse(request, PatchSessionBody);
        if (patch.archived === false && session.ended) {
          throw new SessionApiError(409, "session_ended", `the session ended (${session.ended.reason}); start a new session`);
        }
        let repos: { repo: string }[] | undefined;
        if (patch.repos) {
          // The owner adds repositories by hand (R13). A service acts for the owner but does not declare them.
          if (user.via) throw new SessionApiError(403, "forbidden", "a service cannot add repositories to a session");
          repos = [];
          for (const text of patch.repos) {
            const repo = cleanRepoKey(text);
            if (!repo) throw new SessionApiError(400, "invalid", "each item of \"repos\" must be a repository key (owner/name or <host>/<path>) or a Git URL");
            if (!repos.some((other) => other.repo.toLowerCase() === repo.toLowerCase())) repos.push({ repo });
          }
          const have = session.repos.map((repo) => repo.toLowerCase());
          if (have.length + repos.filter((entry) => !have.includes(entry.repo.toLowerCase())).length > MAX_REPOS) {
            throw new SessionApiError(400, "invalid", `a session has ${MAX_REPOS} repositories at most`);
          }
        }
        // S7: a new policy for the sandbox of the session. It is checked here; the store checks in its transaction that
        // it only narrows the policy that the sandbox has (`policyWidening`).
        if (patch.policy) {
          const problem = sessionPolicyProblem(patch.policy);
          if (problem) throw new SessionApiError(400, "invalid", problem);
          if (!session.currentSandboxId) throw new SessionApiError(409, "conflict", '"policy" needs a session with a sandbox');
          if (needsRunPolicy(user) && !inRunPolicyWindow(user) && (patch.policy.git === undefined || patch.policy.repositories === undefined)) {
            throw new SessionApiError(400, "policy_required", RUN_POLICY_REQUIRED);
          }
        }
        // E6: the question route. A service changes it only while it is the parent; once the owner took the questions
        // (`human`), only the owner changes it back.
        let questions: SessionQuestions | undefined;
        if (patch.questions) {
          if (session.mode !== "chat") throw new SessionApiError(400, "invalid", '"questions" apply only to a chat session');
          checkParentRoute(user, session, "change the question route");
          const current = session.questions ?? { route: "human", escalateAfterSeconds: null, parent: null };
          const parent = current.parent ?? (session.via ? `service:${session.via}` : principalOf(session.ownerUserId));
          questions = questionsFor(user, patch.questions, (await this.store.approvalModeChoice(id)).approvalMode, { ...current, parent });
        }
        const others: string[] = [];
        let changed: Session | null;
        try {
          changed = await this.store.patchSession(user.id, id, { ...patch, repos, questions }, others);
        } catch (error) {
          if (error instanceof PolicyWideningError) throw new SessionApiError(403, "policy_widening", error.message);
          throw error;
        }
        if (!changed) throw new SessionApiError(404, "not_found", "no such session");
        await this.changed(id, []);
        // E6: the escalate times of the open requests changed: set the timer again.
        if (questions) await this.enforceLimits();
        // The archive of a sandbox also archived its other sessions.
        for (const other of others) await this.changed(other, []);
        return Response.json({ session: changed });
      }
      return null;
    }
    if (action === "stream" && method === "GET" && !sub) return this.sessionStream(request, url, session, user);
    if (action === "checkpoints" && method === "GET" && !sub) return Response.json({ checkpoints: await this.store.checkpoints(id) });
    if (action === "items" && method === "GET") {
      if (sub) {
        const item = await this.store.item(id, sub);
        if (!item) throw new SessionApiError(404, "not_found", "no such item");
        return Response.json(item);
      }
      const before = numberParam(url, "before");
      const after = numberParam(url, "after");
      const limit = numberParam(url, "limit");
      return Response.json({ items: await this.store.items(id, { before, after, limit }) });
    }
    if (action === "prompts" && method === "POST" && !sub) return this.prompt(request, session, user, host);
    if (action === "prompts" && method === "POST" && sub && extra === "retry") return this.retry(request, session, user, sub);
    if (action === "prompts" && method === "DELETE" && sub) {
      if (!(await this.store.cancelPrompt(id, sub, actorOf(user)))) {
        throw new SessionApiError(409, "conflict", "the prompt is not in the queue");
      }
      await this.changed(id, []);
      return Response.json({ canceled: sub });
    }
    if (action === "prompts" && method === "GET" && sub && extra === "wait") return this.waitPrompt(request, url, session, user, sub);
    if (action === "bridge" && method === "POST" && !sub) {
      return Response.json({ bridge: await this.startBridge(user, session) });
    }
    if (action === "interrupt" && method === "POST" && !sub) {
      const body = await parse(request, CommandBody);
      return this.command(id, body.clientRequestId, async () => {
        const processing = await this.store.processingPrompt(id);
        if (!processing) throw new SessionApiError(409, "no_bridge", "there is no processing prompt to interrupt without a connected bridge");
        // E8a: a parked prompt has no harness: the control plane ends it (and the park) itself.
        if (session.parked?.promptId === processing.id) {
          const events = await this.store.interruptProcessingPrompt(id, processing.id, PARKED_INTERRUPT, "The prompt was interrupted while the session was parked. Its question was not answered.");
          if (events.length) await this.changed(id, events);
          return { interrupted: true, reason: PARKED_INTERRUPT };
        }
        if (!this.hub.hasBridge(id)) {
          const process = await this.store.bridgeProcess(id);
          await this.interruptLostPrompt(id, processing.id, "The bridge was lost before the interrupt reached the running prompt. The prompt was interrupted; its work may be incomplete.", process ?? undefined);
          return { interrupted: true, reason: "bridge_lost" };
        }
        try {
          const commandId = this.send(id, { type: "turn.interrupt", commandId: newCommandId() });
          return { commandId };
        } catch (error) {
          if (!(error instanceof SessionApiError) || error.code !== "no_bridge") throw error;
          const current = await this.store.processingPrompt(id);
          if (!current) throw error;
          const process = await this.store.bridgeProcess(id);
          await this.interruptLostPrompt(id, current.id, "The bridge was lost before the interrupt reached the running prompt. The prompt was interrupted; its work may be incomplete.", process ?? undefined);
          return { interrupted: true, reason: "bridge_lost" };
        }
      });
    }
    if (action === "requests" && method === "GET" && !sub) {
      const status = url.searchParams.get("status");
      if (status !== null && status !== "open") throw new SessionApiError(400, "invalid", '"status" must be "open"');
      return Response.json({ requests: await this.store.listRequests(id, status === "open" ? { status } : {}) });
    }
    if (action === "requests" && method === "POST" && sub && extra === "escalate") return this.escalate(request, session, user, sub);
    if (action === "requests" && method === "POST" && sub && !extra) {
      const body = await parse(request, ResolveRequestBody);
      checkParentRoute(user, session, "answer a request");
      return this.command(id, body.clientRequestId, async () => {
        const open = (await this.store.openRequests(id)).find(({ request }) => request.id === sub);
        if (!open) throw new SessionApiError(409, "conflict", "the request is not open");
        const normalized = normalizeRequestAnswer(open.request, body.resolution);
        if ("reason" in normalized) throw new SessionApiError(400, "invalid_answer", normalized.reason);
        const resolution = normalized.decision;
        const events = await this.store.resolveRequest(id, sub, actorOf(user), resolution, user.via);
        if (!events) throw new SessionApiError(409, "conflict", "the request is not open");
        // An approver is a person (platform ADR 0006 and 0015): the owner that allows or denies a tool, never a service.
        const approval = open.request.kind === "permission" || open.request.kind === "plan";
        await this.auditRequest("request.answer", auditActorOf(user), user.via ?? null, {
          owner: principalOf(session.ownerUserId), approver: approval && !user.via ? principalOf(user.id) : null, sessionId: id, requestId: sub,
          kind: open.request.kind, decision: resolution.type, outcome: "ok",
        });
        await this.changed(id, events);
        // E8a: a parked harness is gone, and a harness that parks now drops the answer: the answer stays in the store,
        // and the last answer of the park resumes the session with a continuation.
        const parked = await this.store.parkOf(id);
        if (parked || this.parking.has(id)) {
          if (parked) await this.resumeParked(id, parked, host);
          return { resolved: sub, delivered: false, parked: true };
        }
        const commandId = newCommandId();
        const sent = this.hub.sendBridge(id, { type: "request.resolve", commandId, requestId: sub, resolution });
        if (sent) {
          await this.store.markRequestDelivered(id, sub);
          this.rememberPending(commandId, { sessionId: id, type: "request.resolve" });
        }
        return { resolved: sub, delivered: sent };
      });
    }
    if (action === "park" && method === "POST" && !sub) return this.park(request, session, user, host);
    if (action === "approval-mode" && method === "POST" && !sub) {
      if (session.mode !== "chat" || session.source !== "bridge") throw new SessionApiError(409, "conflict", "approval mode applies only to bridged chat sessions");
      const body = await parse(request, SetApprovalModeBody);
      // E6: `auto` approves the open approvals, thus a service sets it only as the parent; `ask` needs somebody to answer.
      checkParentRoute(user, session, "change the approval mode");
      if (body.approvalMode === "ask" && session.questions?.route === "off") {
        throw new SessionApiError(400, "invalid", 'the approval mode "ask" with the question route "off": nobody would answer the approvals');
      }
      return this.command(id, body.clientRequestId, async () => {
        const commandId = await this.chooseApprovalMode(id, body.approvalMode, actorOf(user), user.via);
        return { commandId, approvalMode: body.approvalMode, status: "pending", delivered: this.hub.hasBridge(id) };
      });
    }
    if (action === "configure" && method === "POST" && !sub) {
      const body = await parse(request, ConfigureBody);
      return this.command(id, body.clientRequestId, async () => {
        const { clientRequestId: _, model, ...settings } = body;
        // The model: the control plane keeps the choice, and sends it when the bridge is there and no turn runs.
        // The answer of the harness comes later, as `configStatus` in the config of the session.
        let commandId: string | null = null;
        if (model) {
          await this.checkModel(user.id, session.harness, model);
          commandId = await this.chooseModel(id, model);
        }
        if (settings.mode !== undefined || settings.thinking !== undefined) {
          commandId = this.send(id, { type: "configure", commandId: newCommandId(), ...settings });
        }
        return { commandId, ...(model ? { model, status: "pending" } : {}) };
      });
    }
    if (action === "read" && method === "POST" && !sub) {
      const body = await parse(request, ReadBody);
      await this.store.markRead(user.id, id, Math.min(body.seq, session.lastSeq));
      await this.changed(id, []);
      return Response.json({ read: Math.min(body.seq, session.lastSeq) });
    }
    return null;
  }

  /**
   * The durable, transcript-free status feed for an authorized service app. E4: `include=requests` (a list, comma
   * separated or repeated) adds the request rows; `include=pull_requests` adds the `pull_request.opened` rows (docs/git.md,
   * "The pull requests of a session"); an unknown value is ignored, as an older control plane ignores the query.
   */
  async serviceEvents(request: Request, url: URL, via: string, until: number | null): Promise<Response> {
    const after = numberParam(url, "after") ?? 0;
    const labels = labelFilter(url);
    const included = url.searchParams.getAll("include").flatMap((value) => value.split(",")).map((value) => value.trim());
    const include = { requests: included.includes("requests"), pullRequests: included.includes("pull_requests") };
    const waitSeconds = Math.min(numberParam(url, "wait") ?? SERVICE_EVENT_WAIT_MAX_SECONDS, SERVICE_EVENT_WAIT_MAX_SECONDS);
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const page = await this.store.serviceEventsAfter(via, after, labels, undefined, include);
      if (page.expired) {
        return Response.json({ error: { code: "cursor_expired", message: "the event cursor is older than the retained feed" }, cursor: page.latestCursor }, { status: 410 });
      }
      if (page.invalid) throw new SessionApiError(400, "invalid_cursor", "the cursor is ahead of the event feed");
      if (page.events.length) return Response.json({ events: page.events, cursor: page.cursor, more: page.more });
      const remaining = Math.min(deadline - Date.now(), until === null ? Number.POSITIVE_INFINITY : until - Date.now());
      if (request.signal.aborted || remaining <= 0) return Response.json({ events: [], cursor: after, more: false });
      await this.waitServiceChange(request, via, remaining, async () => {
        const current = await this.store.serviceEventsAfter(via, after, labels, undefined, include);
        return current.events.length > 0 || current.expired || current.invalid;
      });
    }
  }

  private async waitServiceChange(request: Request, via: string, timeoutMs: number, check: () => Promise<boolean>): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(pollTimer);
      request.signal.removeEventListener("abort", onAbort);
      const listeners = this.serviceWaiters.get(via);
      listeners?.delete(finish);
      if (listeners?.size === 0) this.serviceWaiters.delete(via);
      resolve();
    };
    const onAbort = () => finish();
    let timer: ReturnType<typeof setTimeout>;
    let pollTimer: ReturnType<typeof setInterval>;
    let listeners = this.serviceWaiters.get(via);
    if (!listeners) this.serviceWaiters.set(via, (listeners = new Set()));
    listeners.add(finish);
    request.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(finish, timeoutMs);
    // Hub notifications wake this process immediately; the periodic query also sees commits on another store replica.
    pollTimer = setInterval(() => { void check().then((ready) => { if (ready) finish(); }, finish); }, 1000);
    if (request.signal.aborted) finish();
    else void check().then((ready) => { if (ready) finish(); }, finish);
    await promise;
  }

  private async list(url: URL, user: SessionUser): Promise<Response> {
    await this.syncTerminals(user);
    const sessions = await this.store.listSessions(user.id, {
      labels: labelFilter(url),
      backend: url.searchParams.get("backend") ?? undefined,
      projectId: url.searchParams.get("project") ?? undefined,
      sandboxId: url.searchParams.get("sandbox") ?? undefined,
      includeArchived: url.searchParams.get("archived") === "1",
      limit: numberParam(url, "limit"),
      via: user.via ?? undefined,
    });
    return Response.json({ sessions });
  }

  private async create(request: Request, user: SessionUser, host?: SandboxHost): Promise<Response> {
    const body = await parse(request, CreateSessionBody);
    // "cloud" names the cloud backend of this control plane (docs/agent-host.md, section 11).
    if (body.backend === "cloud" && host?.cloudBackend) body.backend = host.cloudBackend;
    if (user.host) {
      // An agent host (docs/agent-host.md, section 12): chat sessions only, on the cloud backend, labels "agentplane.*".
      if (body.mode !== "chat") throw new SessionApiError(400, "invalid", "an agent host makes only chat sessions");
      if (host?.cloudBackend && body.backend !== host.cloudBackend) {
        throw new SessionApiError(400, "invalid", `an agent runs only on the cloud backend "${host.cloudBackend}"`);
      }
      if (body.startBridge) throw new SessionApiError(400, "invalid", 'an agent host cannot use "startBridge"');
      const bad = Object.keys(body.labels ?? {}).find((key) => !key.startsWith("agentplane."));
      if (bad !== undefined) throw new SessionApiError(400, "invalid", `an agent host can set only labels with the prefix "agentplane.", not "${bad}"`);
    }
    // E6: the question route (docs/elicitation.md, section 3.4); only a chat session asks.
    if (body.questions && body.mode !== "chat") throw new SessionApiError(400, "invalid", '"questions" apply only to a chat session');
    const questions = body.mode === "chat" ? questionsFor(user, body.questions, body.approvalMode, null) : undefined;
    // S5: the limits are a whole number from 1 to the maximum of the deployment; only a chat session has a turn.
    if (body.limits) {
      if (body.mode !== "chat") throw new SessionApiError(400, "invalid", '"limits" apply only to a chat session');
      const { timeoutSeconds, maxTurns } = body.limits;
      if (timeoutSeconds !== undefined && timeoutSeconds > this.maxTimeoutSeconds) {
        throw new SessionApiError(400, "invalid", `limits.timeoutSeconds: at most ${this.maxTimeoutSeconds} seconds in this deployment`);
      }
      if (maxTurns !== undefined && maxTurns > this.maxTurns) {
        throw new SessionApiError(400, "invalid", `limits.maxTurns: at most ${this.maxTurns} in this deployment`);
      }
    }
    /** The repositories that a new sandbox clones. */
    let clones: RepoSpec[] = [];
    /** True: the repositories are those of the old sandbox of a fresh start. */
    let fromStore = false;
    if (body.sandbox) {
      if (body.sandboxId) throw new SessionApiError(400, "invalid", 'give "sandbox" or "sandboxId", not the two');
      if (body.mode !== "chat") throw new SessionApiError(400, "invalid", "only a chat session can make a sandbox");
      const computer = body.sandbox.new.computer;
      if (computer !== undefined) {
        // A Docker sandbox on a computer of the local agent (docs/host-agent.md, section 7).
        if (!host?.computerSandbox || !host.computerProblem) throw new SessionApiError(501, "not_implemented", "this control plane has no computers");
        if (body.backend !== "docker") throw new SessionApiError(400, "invalid", `a sandbox on a computer is on the backend "docker", not "${body.backend}"`);
        // The agent does a fixed list of steps (docs/host-agent.md, section 3.3): the repositories, the instructions and
        // the labels are typed data for it. No MCP servers, policy, feeds or start from another sandbox.
        const { name: _name, computer: _computer, labels: _labels, image: _image, ...other } = body.sandbox.new;
        const extra = [
          ...Object.keys(other).filter((key) => (other as Record<string, unknown>)[key] !== undefined),
          ...(body.mcp !== undefined ? ["mcp"] : []),
          ...(body.policy !== undefined ? ["policy"] : []),
        ];
        if (extra.length > 0) throw new SessionApiError(400, "invalid", `a new sandbox on a computer takes no ${extra.join(", ")}`);
        const problem = await host.computerProblem(computer);
        if (problem) throw new SessionApiError(400, "invalid", problem);
      } else {
        if (body.sandbox.new.image !== undefined) throw new SessionApiError(400, "invalid", '"image" is only for a new sandbox on a computer ("computer")');
        if (!host?.cloudBackend) throw new SessionApiError(501, "not_implemented", "this control plane makes no cloud sandboxes");
        if (body.backend !== host.cloudBackend) throw new SessionApiError(400, "invalid", `this control plane makes sandboxes on the backend "${host.cloudBackend}", not "${body.backend}"`);
      }
      let chat = false;
      try {
        chat = getHarness(body.harness).chat === true;
      } catch (error) {
        throw new SessionApiError(400, "invalid", message(error));
      }
      if (!chat) throw new SessionApiError(400, "invalid", `the harness "${body.harness}" has no chat adapter`);
      if (!this.startBridgeIn) throw new SessionApiError(501, "not_implemented", "this control plane cannot start a bridge");
      const name = body.sandbox.new.name;
      if (name !== undefined && !NAME_PATTERN.test(name)) throw new SessionApiError(400, "invalid", "the sandbox name must start with a letter and have only a-z, 0-9, and -, max 40");
      if (body.repos.length > 0) {
        // The repository spec (docs/repositories-design.md, slice R1): each field is checked here, before the session exists.
        try {
          clones = checkRepoSpecs(body.repos);
        } catch (error) {
          if (error instanceof RepoSpecError) throw new SessionApiError(400, "invalid", error.message);
          throw error;
        }
        for (const spec of clones) {
          const problem = host.cloneProblem(spec.repo);
          if (problem) throw new SessionApiError(400, "invalid", problem);
          // The list of the deployment: before the sandbox is made, for a clear error (the Git proxy also refuses it).
          const refused = host.repoListProblem?.(spec.repo, body.policy?.repositories !== undefined);
          if (refused) throw new SessionApiError(403, refused.code, refused.message);
        }
      }
    }
    // The sandbox layer of a new sandbox (docs/agent-host.md, section 11): only with `sandbox: { new: {} }`.
    if (body.mcp !== undefined || body.instructions !== undefined) {
      if (!body.sandbox) throw new SessionApiError(400, "invalid", '"mcp" and "instructions" need "sandbox": { "new": {} }; an existing sandbox keeps its own');
      if (body.instructions !== undefined && new TextEncoder().encode(body.instructions).length > MAX_INSTRUCTIONS_BYTES) {
        throw new SessionApiError(400, "invalid", `"instructions" can have at most ${MAX_INSTRUCTIONS_BYTES} bytes`);
      }
      if (body.mcp !== undefined) {
        if (!host?.checkMcp) throw new SessionApiError(501, "not_implemented", 'this control plane cannot take "mcp"');
        try {
          host.checkMcp(body.mcp);
        } catch (error) {
          throw new SessionApiError(400, "invalid", message(error));
        }
      }
    }
    // R-15: the Git and pull-request policy of the new sandbox (docs/git.md, "The policy of a session").
    if (body.policy !== undefined) {
      if (!body.sandbox) throw new SessionApiError(400, "invalid", '"policy" needs "sandbox": { "new": {} }; an existing sandbox keeps its own');
      const problem = sessionPolicyProblem(body.policy);
      if (problem) throw new SessionApiError(400, "invalid", problem);
    }
    if (body.sandboxId) {
      const sandbox = (await this.sandboxes?.(user.id))?.find((entry) => entry.sandboxId === body.sandboxId);
      // A service can use only a sandbox that it made.
      if (!sandbox || (user.via && sandbox.via !== user.via)) throw new SessionApiError(404, "not_found", "no such sandbox");
      if (sandbox.backend !== body.backend) throw new SessionApiError(400, "invalid", `the sandbox is on the backend "${sandbox.backend}", not "${body.backend}"`);
    }
    // S7 (platform ADR 0015, decision 4): a session with a sandbox that an app-only service or an agent host makes for a
    // person carries "git" and "repositories": the new policy, or the policy that the existing sandbox has. An
    // app-only service without them is in the window of one minor release (`APP_RUN_POLICY_REQUIRED`).
    let policyMissing = false;
    if (needsRunPolicy(user) && (body.sandbox || body.sandboxId)) {
      const policy = body.policy ?? (body.sandboxId ? await this.store.sandboxPolicy(user.id, body.sandboxId) : null);
      if (policy?.git === undefined || policy.repositories === undefined) {
        if (!inRunPolicyWindow(user)) throw new SessionApiError(400, "policy_required", RUN_POLICY_REQUIRED);
        policyMissing = true;
      }
    }
    // R-7 (docs/agent-host.md, section 15): the person pays with their own logins, never with those of the agent.
    if (host?.loginProblem && (body.sandbox || body.sandboxId)) {
      const policy = body.policy ?? (body.sandboxId ? await this.store.sandboxPolicy(user.id, body.sandboxId) : null);
      const problem = await host.loginProblem(policy);
      if (problem) throw new SessionApiError(409, "login_required", problem);
    }
    if (body.sandboxId && body.mode === "chat") {
      const holder = await this.store.chatSessionOnSandbox(user.id, body.sandboxId);
      // A retry with the same clientRequestId finds its own session in the receipt below.
      const own = holder && body.clientRequestId ? await this.store.receipt(newKey(user), body.clientRequestId) : null;
      // A service gets no session ID of the person (docs/service-callers.md).
      if (holder && !own) throw new SessionApiError(409, "conflict", user.via ? "the sandbox has a chat session" : `the sandbox has a chat session: ${holder}`);
    }
    if (body.startBridge) {
      if (!body.sandboxId) throw new SessionApiError(400, "invalid", '"startBridge" needs "sandboxId"');
      if (body.mode !== "chat") throw new SessionApiError(400, "invalid", "only a chat session has a bridge");
      if (!this.startBridgeIn) throw new SessionApiError(501, "not_implemented", 'this control plane cannot start a bridge; run "sand chat" on your computer');
    }
    // A new sandbox: its ID and name are known now, thus the session has its sandbox from the start.
    // A name is not unique (0.20.0, docs/sandbox-updates-and-names.md, part 3): a name in use makes a new sandbox.
    let plan: SandboxPlan | null = null;
    if (body.sandbox) {
      const { name: given, from, labels, feeds, defaultFeeds } = body.sandbox.new;
      let source: TerminalSandbox | undefined;
      if (from) {
        source = (await this.sandboxes?.(user.id))?.find((entry) => entry.sandboxId === from);
        // A service can start fresh only from a sandbox that it made.
        if (!source || (user.via && source.via !== user.via)) throw new SessionApiError(404, "not_found", "no such sandbox");
        // The repositories of the old sandbox, when the request names none: their keys, cloned at the default branch
        // (the stored branch can be the local branch of a --from checkout, which the Git host may not have).
        if (body.repos.length === 0) {
          body.repos = (await this.store.sandboxRepos(user.id, from)).map((entry) => ({ ...entry }));
          fromStore = true;
          clones = body.repos.filter((entry) => isSafeFolder(repoFolder(entry))).map((entry) => ({ repo: entry.repo }));
        }
      }
      plan = {
        sandboxId: newSandboxId(),
        name: given ?? source?.name ?? nameFromText(body.prompt ?? body.title ?? ""),
        ...(from ? { from } : {}),
        ...(labels ? { labels } : {}),
        ...(feeds !== undefined || defaultFeeds !== undefined ? { feeds: { names: feeds ?? [], defaults: defaultFeeds ?? true } } : {}),
        ...(body.sandbox.new.computer ? { computer: body.sandbox.new.computer } : {}),
        ...(body.sandbox.new.computer && body.sandbox.new.image ? { image: body.sandbox.new.image } : {}),
      };
      if (plan.feeds) {
        try {
          host!.checkFeeds?.(plan.feeds);
        } catch (error) {
          throw new SessionApiError(400, "invalid", message(error));
        }
      }
    }
    // R-15: a sandbox with no Git access clones nothing (also the repositories of a fresh start).
    if (body.policy?.git === "none" && clones.length > 0) {
      throw new SessionApiError(400, "invalid", '"policy.git": "none" cannot clone repositories; give no "repos"');
    }
    // S7: the Git proxy would refuse the clone of a repository outside "policy.repositories".
    const repositories = body.policy?.repositories;
    const unlisted = repositories ? clones.find((spec) => !policyHasRepository(repositories, spec.repo)) : undefined;
    if (unlisted) throw new SessionApiError(400, "invalid", `"repos": ${unlisted.repo} is not in "policy.repositories"`);
    // The model of a chat: the selection of the person, else the default. No model: refuse before the sandbox starts.
    let model = body.model;
    if (body.mode === "chat") {
      const list = await this.modelList(user.id, body.harness);
      if (list) {
        if (model && !list.models.some((entry) => entry.id === model)) {
          throw new SessionApiError(400, "model_not_available", `the model "${model}" is not available for your account; select a model of GET /v1/models`);
        }
        model ??= list.default ?? undefined;
        if (!model && (body.prompt || body.sandbox)) {
          throw new SessionApiError(409, "no_model", list.error ?? "no model is available for your account");
        }
      }
    }
    // The keys to record: a branch or a tag of a spec is its base branch; a commit ID is not.
    const repos: RepoRef[] = body.sandbox && !fromStore
      ? clones.map((spec) => ({ repo: spec.repo, ...(spec.ref && !isCommitRef(spec.ref) ? { baseBranch: spec.ref } : {}) }))
      : body.repos.map((entry) => ({ repo: entry.repo, ...(entry.baseBranch ? { baseBranch: entry.baseBranch } : {}) }));
    let madeNow = false;
    const make = async () => {
      madeNow = true;
      const session = await this.store.createSession({
        currentSandboxId: plan?.sandboxId ?? body.sandboxId ?? null,
        ownerUserId: user.id,
        tenantId: user.tenant,
        title: body.title ?? body.prompt?.slice(0, 60) ?? "New session",
        harness: body.harness,
        backend: body.backend,
        mode: body.mode,
        approvalMode: body.approvalMode,
        ...(questions ? { questions } : {}),
        source: "bridge",
        repos,
        via: user.via ?? null,
        ...(user.chain?.length ? { viaChain: user.chain } : {}),
        labels: body.labels,
        ...(plan && body.policy ? { policy: body.policy } : {}),
        // Checked by `CreateSessionBody` (`SWITCHBOARD_PROFILE_PATTERN`); fixed for the life of the session.
        ...(body.switchboardProfile !== undefined ? { switchboardProfile: body.switchboardProfile } : {}),
        // The deadline is absolute from the create, on the clock of the control plane: a restart does not move it.
        ...(body.limits && (body.limits.timeoutSeconds !== undefined || body.limits.maxTurns !== undefined)
          ? {
              limits: {
                deadlineAt: body.limits.timeoutSeconds === undefined ? null : new Date(this.clock() + body.limits.timeoutSeconds * 1000).toISOString(),
                maxTurns: body.limits.maxTurns ?? null,
              },
            }
          : {}),
      });
      if (body.limits?.timeoutSeconds !== undefined) await this.enforceLimits();
      if (user.host?.actor) await this.store.addActor(session.id, user.host.actor);
      // The sandbox record keeps the repositories too: a later session of the sandbox gets them.
      if (plan && repos.length > 0) await this.store.setSandboxRepos(user.id, plan.sandboxId, repos);
      // Before the first prompt: the first prompt waits until the harness accepts the model.
      if (model) await this.store.setModelChoice(session.id, { model, status: "pending", commandId: newCommandId() });
      if (body.prompt) {
        await this.store.queuePrompt(session.id, {
          clientRequestId: body.clientRequestId ? `${body.clientRequestId}:first` : crypto.randomUUID(),
          content: body.prompt,
          intent: "queue",
          author: actorOf(user),
          source: sourceOf(user),
          actorName: user.host?.actorName ?? undefined,
          via: user.via,
        });
      }
      if (plan) await this.notice(session.id, `Making the sandbox ${plan.name}.`, "info");
      await this.changed(session.id, []);
      const answer = { session: (await this.store.getSession(user.id, session.id))! };
      return plan ? { ...answer, sandbox: plan } : answer;
    };
    // The receipt of a new session has the key of the person, because the session has no ID yet.
    const created = body.clientRequestId
      ? await this.command(newKey(user), body.clientRequestId, make, 201)
      : Response.json(await make(), { status: 201 });
    if (plan && madeNow && created.status === 201) {
      // Not in the request: a sandbox takes some minutes. The client sees the progress in the transcript.
      const answer = (await created.clone().json()) as { session: Session };
      this.later(this.makeSandbox(host!, user, answer.session, plan, body.harness, clones, {
        ...(body.mcp !== undefined ? { mcp: body.mcp } : {}),
        ...(body.instructions ? { instructions: body.instructions } : {}),
      }));
    }
    // S7 window (`APP_RUN_POLICY_REQUIRED`): the session of an app-only service without the policy. One audit record
    // for each new session (a retry with the same clientRequestId makes none); the header on each answer.
    if (policyMissing && created.status === 201) {
      if (madeNow && this.audit) {
        const { session } = (await created.clone().json()) as { session: Session };
        await this.audit({
          actor: `user:${user.id}`,
          action: "session.policy_missing",
          detail: { caller: `service:${user.via}`, owner: `user:${user.id}`, sessionId: session.id, sandboxId: session.currentSandboxId },
          via: user.via ?? null,
        }).catch((error) => console.error(`the audit record of the missing policy of session ${session.id} failed: ${message(error)}`));
      }
      created.headers.set("x-sand-deprecation", RUN_POLICY_DEPRECATION);
    }
    if (!body.startBridge || created.status !== 201) return created;
    // Outside the receipt: a retry of the same request starts the bridge again if the first start failed.
    // sand-bridge-start does nothing when the bridge runs.
    const answer = (await created.json()) as { session: Session };
    return Response.json({ ...answer, bridge: await this.startBridge(user, answer.session) }, { status: 201, headers: created.headers });
  }

  /** Make the sandbox of a new session. A failure shows in the transcript, and the session becomes failed. */
  private async makeSandbox(
    host: SandboxHost,
    user: SessionUser,
    session: Session,
    plan: SandboxPlan,
    harness: string,
    repos: RepoSpec[],
    layer: { mcp?: unknown; instructions?: string } = {},
  ): Promise<void> {
    try {
      if (plan.computer) {
        // The agent of the computer makes and connects the sandbox; then the bridge starts through sand-link.
        const made = await host.computerSandbox!({
          sandboxId: plan.sandboxId,
          name: plan.name,
          harness,
          computer: plan.computer,
          ...(repos.length > 0 ? { repos } : {}),
          ...(layer.instructions ? { instructions: layer.instructions } : {}),
          ...(plan.labels ? { labels: plan.labels } : {}),
          ...(plan.image ? { image: plan.image } : {}),
        });
        if (!made.endpoint) throw new Error("the sandbox has no link to the control plane");
        const bridge = await this.startBridge(user, session);
        if (bridge.state === "failed") throw new Error(bridge.message);
        return;
      }
      const progress = (text: string, level: "info" | "error") => this.notice(session.id, text, level);
      const made = await host.newSandbox({ ...plan, harness, repos, progress, ...layer });
      if (!made.endpoint) throw new Error("the sandbox has no link to the control plane");
      // The prepare of the sandbox started the bridge (ensureChat). The first prompt starts after `hello`.
    } catch (error) {
      await this.fail(session.id, `The sandbox ${plan.name} was not made: ${message(error)}`);
    }
  }

  /** Start the stopped sandbox of a session for a prompt (phase 3d). The prepare starts the bridge again. */
  private async wake(host: SandboxHost, session: Session, sandbox: TerminalSandbox): Promise<void> {
    if (this.waking.has(sandbox.sandboxId)) return;
    this.waking.add(sandbox.sandboxId);
    try {
      await this.notice(session.id, `Starting the sandbox ${sandbox.name}. The prompt starts when the agent is ready.`, "info");
      await host.startSandbox(sandbox.sandboxId);
    } catch (error) {
      await this.notice(session.id, `The sandbox ${sandbox.name} did not start: ${message(error)}`, "error");
    } finally {
      this.waking.delete(sandbox.sandboxId);
    }
  }

  /** Make new compute for the sandbox of a session with no compute. The prompts wait in the queue until `hello`. */
  private async revive(host: SandboxHost, session: Session, sandbox: TerminalSandbox): Promise<void> {
    if (this.waking.has(sandbox.sandboxId)) return;
    this.waking.add(sandbox.sandboxId);
    try {
      const checkpoint = await this.store.latestCheckpoint(session.id);
      await this.notice(
        session.id,
        checkpoint
          ? `The sandbox ${sandbox.name} has no compute. Making new compute; the session restores from the checkpoint of ${checkpoint.at}.`
          : `The sandbox ${sandbox.name} has no compute, and the session has no checkpoint. Making new compute with an empty workspace.`,
        checkpoint ? "info" : "error",
      );
      const progress = (text: string, level: "info" | "error") => this.notice(session.id, text, level);
      await host.recreateSandbox!({ sandboxId: sandbox.sandboxId, harness: session.harness, progress });
    } catch (error) {
      await this.notice(session.id, `The new compute for ${sandbox.name} was not made: ${message(error)}`, "error");
    } finally {
      this.waking.delete(sandbox.sandboxId);
    }
  }

  /**
   * After the retirement of the compute of a sandbox (POST /v1/sandboxes/{id}/retire, or the automatic retirement with
   * `idleSince`): the session continues with no compute. A prompt that came during the retirement makes new compute at once.
   */
  async sandboxRetired(userId: string, sandboxId: string, host: SandboxHost, idleSince?: string): Promise<void> {
    const id = await this.store.chatSessionOnSandbox(userId, sandboxId);
    const session = id ? await this.store.getSession(userId, id) : null;
    if (!id || !session || session.status === "archived") return;
    if (session.status === "moving") await this.store.setRuntime(id, { status: "idle" });
    const checkpoint = await this.store.latestCheckpoint(id);
    const why = idleSince ? `The sandbox had no activity since ${idleSince}, thus the control plane removed its compute. ` : "";
    await this.notice(id, `${why}Saved${checkpoint ? ` at ${checkpoint.at}` : ""}; no compute. The next prompt makes new compute and restores the session.`, "info");
    if (await this.store.hasQueuedPrompt(id)) {
      const sandbox = (await this.sandboxes?.(userId))?.find((entry) => entry.sandboxId === sandboxId);
      if (sandbox && host.recreateSandbox) this.later(this.revive(host, (await this.store.getSession(userId, id))!, sandbox));
    }
  }

  /** Add a line of the control plane to the transcript of a session (for the service, for example the image roll). */
  async noticeFor(id: string, text: string, level: "info" | "error"): Promise<void> {
    await this.notice(id, text, level);
  }

  /** Add a line of the control plane to the transcript. */
  private async notice(id: string, text: string, level: "info" | "error"): Promise<void> {
    const item = { kind: "notice" as const, id: `notice_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`, text, level };
    await this.changed(id, await this.store.append(id, [{ type: "item.upsert", actor: "control", data: { type: "item.upsert", item } }]));
  }

  private async fail(id: string, text: string): Promise<void> {
    await this.notice(id, text, "error");
    await this.store.setRuntime(id, { status: "failed" });
    await this.changed(id, []);
  }

  /**
   * The one agent of a sandbox: find its chat session, or make one, and start its bridge.
   * The control plane calls it when it prepares a cloud sandbox (after "new" and "start").
   * A failure of the bridge is in the answer, not an error.
   */
  async ensureChat(user: SessionUser, sandbox: { sandboxId: string; name: string; backend: string; harness: string; via?: string | null; viaChain?: string[] }): Promise<{ sessionId: string; bridge: BridgeStart }> {
    let id = await this.store.chatSessionOnSandbox(user.id, sandbox.sandboxId);
    if (id) {
      // A chat session of a service on a sandbox that is not (or no longer) of that service, for example after a move
      // by the person: it loses the sandbox, and the sandbox gets a new chat session (docs/service-callers.md).
      const held = await this.store.getSession(user.id, id);
      if (held?.via && held.via !== (sandbox.via ?? null)) {
        await this.sandboxRemoved(user.id, sandbox.sandboxId, { via: held.via, reason: "the sandbox is not of the service" });
        id = null;
      }
    }
    if (!id) {
      const session = await this.store.createSession({
        currentSandboxId: sandbox.sandboxId,
        ownerUserId: user.id,
        tenantId: user.tenant,
        title: sandbox.name,
        harness: sandbox.harness,
        backend: sandbox.backend,
        mode: "chat",
        source: "bridge",
        // The chat session of a sandbox takes the service of the sandbox, and the chain of an agent host call (R-7).
        via: sandbox.via ?? null,
        ...(sandbox.viaChain?.length ? { viaChain: sandbox.viaChain } : {}),
      });
      id = session.id;
      await this.changed(id, []);
    }
    let session = await this.store.getSession(user.id, id);
    if (!session) throw new Error(`the chat session ${id} of the sandbox is not of this person`);
    // The owner archived the sandbox, and now starts it ("sand start", "sand chat"): the start restores it.
    if (await this.store.sandboxArchived(user.id, sandbox.sandboxId)) {
      if (session.status === "archived") session = (await this.store.patchSession(user.id, id, { archived: false })) ?? session;
      await this.store.unarchiveSandbox(user.id, sandbox.sandboxId);
      await this.changed(id, []);
    }
    if (session.status === "archived") return { sessionId: id, bridge: { state: "failed", message: "the chat session of the sandbox is archived" } };
    const bridge = await this.startBridge(user, session);
    if (bridge.state === "failed") await this.fail(id, `The agent did not start: ${bridge.message}`);
    return { sessionId: id, bridge };
  }

  /** Start the bridge of a chat session in its sandbox. A failure is in the answer, not an error: the session stays. */
  private async startBridge(user: SessionUser, session: Session): Promise<BridgeStart> {
    if (session.mode !== "chat" || session.source !== "bridge") throw new SessionApiError(409, "conflict", "only a chat session has a bridge");
    if (!session.currentSandboxId) throw new SessionApiError(409, "conflict", "the session has no sandbox");
    if (!this.startBridgeIn) throw new SessionApiError(501, "not_implemented", "this control plane cannot start a bridge; run \"sand chat\" on your computer");
    // The sandbox of a session of a service must be a sandbox of that service: the ID of a deleted sandbox can come back
    // as a sandbox of the person (docs/service-callers.md). 404 and no name.
    if (session.via) {
      const sandbox = (await this.sandboxes?.(user.id))?.find((entry) => entry.sandboxId === session.currentSandboxId);
      if (!sandbox || sandbox.via !== session.via) throw new SessionApiError(404, "not_found", "no such sandbox");
    }
    if (this.hub.hasBridge(session.id)) return { state: "connected" };
    try {
      const state = await this.startBridgeIn(user.id, session);
      return { state: state === "running" ? "running" : "started" };
    } catch (error) {
      return { state: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async snapshot(session: Session) {
    const id = session.id;
    // 0.9.3: an old log (0.9.2) has its failures only as events; make their transcript notices first.
    await this.store.backfillNotices(id).catch((error) =>
      console.error(`the backfill of notices failed: ${error instanceof Error && error.name === "AbortError" ? "startup fetch was aborted" : error instanceof Error ? error.message : "unknown error"}`),
    );

    return {
      session,
      queue: await this.store.queue(id),
      requests: await this.store.openRequests(id),
      items: await this.store.items(id, { limit: SNAPSHOT_ITEMS }),
      drafts: this.hub.draftsOf(id).map(({ kind: _, ...draft }) => draft),
      config: await this.configOf(id),
      // 0.9.3: the last prompt if it failed. The client shows the error and a retry.
      failure: await this.store.lastFailure(id),
      bridge: this.hub.hasBridge(id),
      lastSeq: session.lastSeq,
      // The totals of all usage events up to lastSeq: a page that opens late shows the full session.
      usage: await this.store.usageTotals(id, session.lastSeq),
    };
  }

  private async prompt(request: Request, session: Session, user: SessionUser, host?: SandboxHost): Promise<Response> {
    const body = await parse(request, PostPromptBody);
    if (session.source === "capture") {
      throw new SessionApiError(409, "conflict", "a captured session does not run in sand; it only has a transcript");
    }
    if (session.ended) throw new SessionApiError(409, "session_ended", `the session ended (${session.ended.reason}); start a new session`);
    if (session.status === "archived") throw new SessionApiError(409, "conflict", "the session is archived");
    const { prompt, created } = await this.store.queuePrompt(session.id, {
      clientRequestId: body.clientRequestId,
      content: body.content,
      intent: body.intent,
      author: actorOf(user),
      source: sourceOf(user),
      actorName: user.host?.actorName ?? undefined,
      via: user.via,
    });
    if (created) {
      await this.changed(session.id, []);
      const steer = body.intent === "steer" && session.status === "running" && (session.capabilities.includes("prompt.steer") || session.capabilities.includes("steer"));
      if (steer && this.hub.hasBridge(session.id)) {
        const events = await this.store.steerPrompt(session.id, prompt.id);
        if (events.length) {
          await this.changed(session.id, events);
          this.send(session.id, { type: "prompt.steer", commandId: newCommandId(), promptId: prompt.id, content: prompt.content });
        }
      } else {
        await this.dispatch(session.id);
      }
      // A prompt for a stopped sandbox starts the sandbox (phase 3d). The prompt waits in the queue. E8a: a parked
      // session wakes only for its answers (a prompt runs after the parked prompt anyway).
      const parked = await this.store.parkOf(session.id);
      if (parked) await this.resumeParked(session.id, parked, host);
      else await this.wakeSandbox(session, user.id, host);
    }
    return Response.json({ prompt }, { status: created ? 202 : 200 });
  }

  /**
   * Start the cloud sandbox of a chat session with no bridge: `wake` a stopped one, `revive` one with no compute. The
   * bridge then connects, and its `hello` continues the session. False: nothing started (a running sandbox, another
   * backend, no cloud, a sandbox of another service).
   */
  private async wakeSandbox(session: Session, userId: string, host?: SandboxHost): Promise<boolean> {
    if (!host || session.mode !== "chat" || !session.currentSandboxId || this.hub.hasBridge(session.id)) return false;
    const sandbox = (await this.sandboxes?.(userId))?.find((entry) => entry.sandboxId === session.currentSandboxId);
    // A sandbox on a computer of the local agent (docs/host-agent.md, section 7): the agent starts a stopped one.
    if (sandbox?.computer && !session.via) {
      if (sandbox.state !== "stopped") return false;
      this.later(this.wake(host, session, sandbox));
      return true;
    }
    if (!host.cloudBackend) return false;
    // A session of a service wakes only a sandbox of that service.
    const own = !session.via || sandbox?.via === session.via;
    if (!own || !sandbox || sandbox.backend !== host.cloudBackend) return false;
    // No compute (retired) or lost compute: new compute restores the session from its checkpoint.
    if ((sandbox.compute === false || sandbox.state === "lost" || sandbox.state === "retired") && host.recreateSandbox) this.later(this.revive(host, session, sandbox));
    else if (sandbox.state === "stopped" || sandbox.state === "idle") this.later(this.wake(host, session, sandbox));
    else return false;
    return true;
  }

  /** Wait for one prompt to finish; its session lookup applies owner and service-via scope. */
  private async waitPrompt(request: Request, url: URL, session: Session, user: SessionUser, promptId: string): Promise<Response> {
    const timeoutSeconds = Math.min(numberParam(url, "timeout") ?? 30, SESSION_PROMPT_WAIT_MAX_SECONDS);
    const until = url.searchParams.get("until");
    if (until !== null && until !== "input") throw new SessionApiError(400, "invalid", '"until" must be "input"');
    const untilInput = until === "input";
    const initial = await this.store.prompt(session.id, promptId);
    if (!initial) throw new SessionApiError(404, "not_found", "no such prompt");
    if (!TERMINAL_PROMPT_STATUS[initial.status] && timeoutSeconds > 0) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      let finished = false;
      let stop = () => {};
      let timer: ReturnType<typeof setTimeout>;
      const finish = (error?: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        stop();
        request.signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish();
      const check = async () => {
        try {
          if (!(await this.allowed(user))) throw new SessionApiError(403, "forbidden", "the service may no longer act for this person");
          const prompt = await this.store.prompt(session.id, promptId);
          if (!prompt) throw new SessionApiError(404, "not_found", "no such prompt");
          const hasInput = untilInput && (await this.store.listRequests(session.id, { status: "open", promptId })).length > 0;
          if (TERMINAL_PROMPT_STATUS[prompt.status] || hasInput) finish();
        } catch (error) {
          finish(error);
        }
      };
      const untilMs = user.until ?? Number.POSITIVE_INFINITY;
      const waitMs = Math.min(timeoutSeconds * 1000, Math.max(0, untilMs - Date.now()));
      request.signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (user.until !== null && user.until !== undefined && Date.now() >= user.until) {
          finish(new SessionApiError(403, "forbidden", "the service token expired while waiting"));
        } else {
          finish();
        }
      }, waitMs);
      stop = this.hub.onSession(session.id, (signal) => {
        if (signal.kind === "events" || signal.kind === "status") void check();
      });
      if (request.signal.aborted) onAbort();
      else void check();
      await promise;
    }
    if (!(await this.allowed(user))) throw new SessionApiError(403, "forbidden", "the service may no longer act for this person");
    const [prompt, current] = await Promise.all([this.store.prompt(session.id, promptId), this.store.sessionById(session.id)]);
    if (!prompt || !current) throw new SessionApiError(404, "not_found", "no such prompt");
    const status = prompt.status === "completed" ? "done" : prompt.status === "failed" ? "failed" : prompt.status === "canceled" ? (prompt.startedAt ? "interrupted" : "cancelled") : "running";
    const requests = await this.store.listRequests(session.id, { status: "open", promptId });
    const needsInput = status === "running" && requests.length > 0;
    return Response.json({ status, prompt, bridge: this.hub.hasBridge(session.id), sessionStatus: current.status, needsInput, parked: current.parked?.promptId === promptId, requests, ...(current.questions ? { route: current.questions.route } : {}), ...(TERMINAL_PROMPT_STATUS[prompt.status] ? { result: await this.store.promptResult(session.id, promptId) } : {}) });
  }

  /**
   * E6: `POST /v1/sessions/<id>/requests/<rid>/escalate`: the parent gives an open request to the owner (docs/elicitation.md,
   * section 3.4). Only in the route `parent`; the owner and the parent may (section 3.7). The request stays open, and
   * the first answer of the two wins. The event `request.escalated` (with the redacted note), the feed row, and the
   * audit record `request.escalate` (no note).
   */
  private async escalate(request: Request, session: Session, user: SessionUser, requestId: string): Promise<Response> {
    const body = await parse(request, EscalateRequestBody);
    const route = session.questions?.route ?? "human";
    if (route !== "parent") {
      checkParentRoute(user, session, "escalate a request");
      throw new SessionApiError(409, "not_parent_route", `the question route of this session is "${route}": its requests already go to the owner`);
    }
    return this.command(session.id, body.clientRequestId, async () => {
      const open = (await this.store.listRequests(session.id, { status: "open" })).find((entry) => entry.id === requestId);
      if (!open) throw new SessionApiError(409, "conflict", "the request is not open");
      if (open.escalatedAt) throw new SessionApiError(409, "conflict", `the request escalated at ${open.escalatedAt}`);
      const note = body.note?.trim() || undefined;
      const escalated = await this.store.escalateRequest(session.id, requestId, { actor: actorOf(user), by: "parent", ...(note ? { note } : {}), via: user.via ?? null });
      if (!escalated) throw new SessionApiError(409, "conflict", "the request is not open");
      await this.changed(session.id, escalated.events);
      await this.auditRequest("request.escalate", auditActorOf(user), user.via ?? null, {
        owner: principalOf(session.ownerUserId), approver: null, sessionId: session.id, requestId, kind: escalated.kind, by: "parent", outcome: "ok",
      });
      return { escalated: requestId, kind: escalated.kind };
    });
  }

  /**
   * E8a: `POST /v1/sessions/<id>/park` (docs/elicitation.md, section 3.5): park the session now, while its prompt only
   * waits for questions. The owner only (E8a parks on demand; E8b adds the timer). The steps: the conditions
   * (`parkProblem`); `park` to the bridge (a checkpoint, then the harness stops with `turn.parked`, which the store
   * records with `session.parked`); the audit record `session.park`; then `shutdown` (reason `park`) and the stop of the
   * sandbox in the background. An answer that came during the park resumes the session at once.
   */
  private async park(request: Request, session: Session, user: SessionUser, host?: SandboxHost): Promise<Response> {
    const body = await parse(request, CommandBody);
    if (user.via) throw new SessionApiError(403, "forbidden", "only the owner parks a session");
    const id = session.id;
    return this.command(id, body.clientRequestId, async () => {
      const ready = await this.parkProblem(session, user.id, host);
      if ("code" in ready) throw new SessionApiError(409, ready.code, ready.message);
      this.parking.add(id);
      let result: { ok: boolean; error?: string };
      try {
        result = await this.sendAndWait(id, { type: "park", commandId: newCommandId(), requestIds: ready.requestIds }, PARK_WAIT_MS);
      } finally {
        this.parking.delete(id);
      }
      // The park event is stored before the result (the bridge sends its events first): it is the proof of the park.
      const park = await this.store.parkOf(id);
      if (!park) {
        // The harness still runs and waits: an answer that came during the try (stored, not delivered) goes to it now.
        const prompt = await this.store.processingPrompt(id);
        if (prompt) await this.deliverAnswers(id, prompt.id);
        throw new SessionApiError(409, "park_failed", `the bridge did not park the session (${result.error ?? "no park event"}); the turn goes on`);
      }
      await this.audit?.({
        actor: auditActorOf(user), action: "session.park", via: null,
        detail: { owner: principalOf(session.ownerUserId), sessionId: id, promptId: park.promptId, requests: park.requestIds.length, checkpointId: park.checkpointId, automatic: false, outcome: "ok" },
      }).catch((error) => console.error(`the audit record session.park of session ${id} failed: ${message(error)}`));
      const state = await this.parkState(id, park);
      if (state === "canceled") {
        await this.endCanceledPark(id, park);
        return { parked: false, canceled: true, promptId: park.promptId, requestIds: park.requestIds, checkpointId: park.checkpointId };
      }
      if (state === "answered") {
        await this.resumeParked(id, park, host);
        return { parked: false, resumed: true, promptId: park.promptId, checkpointId: park.checkpointId };
      }
      this.later(this.stopParked(id, ready.sandboxId, host!).catch((error) => console.error(`the stop of the parked session ${id} failed: ${message(error)}`)));
      return { parked: true, promptId: park.promptId, requestIds: park.requestIds, checkpointId: park.checkpointId };
    });
  }

  /**
   * E8a: why the session cannot park now (docs/elicitation.md, section 3.5), or the requests to park and the sandbox.
   * A cloud sandbox of this control plane with session files, a bridge with the feature `park`, a running prompt whose
   * open requests are all questions, and no running work except the tool calls of these questions.
   */
  private async parkProblem(session: Session, userId: string, host?: SandboxHost): Promise<{ code: string; message: string } | { requestIds: string[]; sandboxId: string }> {
    const id = session.id;
    if (session.mode !== "chat" || session.source !== "bridge" || !session.currentSandboxId) return { code: "conflict", message: "only the chat session of a sandbox parks" };
    if (session.parked) return { code: "parked", message: `the session is parked since ${session.parked.at}` };
    if (!this.files) return { code: "park_unsupported", message: "this control plane keeps no session files: a park needs a checkpoint" };
    const sandbox = (await this.sandboxes?.(userId))?.find((entry) => entry.sandboxId === session.currentSandboxId);
    // A sandbox on a computer of the local agent parks too (docs/host-agent.md, section 7): the agent stops it, and
    // the answer starts it again, as for a prompt.
    const onComputer = sandbox?.computer !== undefined && !session.via;
    if (!sandbox || !host?.stopSandbox || (!onComputer && (!host.cloudBackend || sandbox.backend !== host.cloudBackend))) {
      return { code: "park_unsupported", message: "only a cloud sandbox of the control plane or a sandbox on a computer parks; a local sandbox waits in memory" };
    }
    if (!this.hub.hasBridge(id)) return { code: "no_bridge", message: "the session has no connected bridge" };
    if (!this.bridgeInfo.get(id)?.features.includes(BRIDGE_FEATURE_PARK)) {
      return { code: "park_unsupported", message: "the bridge of this sandbox cannot park (an image before recipe 40); `sand roll` gives it the current image" };
    }
    const prompt = await this.store.processingPrompt(id);
    const open = prompt && session.status === "running" ? await this.store.listRequests(id, { status: "open" }) : [];
    if (!open.length) return { code: "not_waiting", message: "no running prompt waits for an answer" };
    if (open.some((entry) => entry.request.kind !== "question")) {
      return { code: "not_waiting", message: "an approval or a choice waits: only a session that waits for questions parks" };
    }
    const linked = new Set(open.map((entry) => entry.request.toolCallItemId).filter(Boolean));
    const busy = (await this.store.runningItems(id)).filter((item) => !(item.kind === "tool_call" && linked.has(item.id)));
    if (busy.length) return { code: "busy", message: `the agent still runs work that a park would stop: ${busy.map((item) => `${item.kind} ${item.id}`).join(", ")}` };
    return { requestIds: open.map((entry) => entry.id), sandboxId: sandbox.sandboxId };
  }

  /**
   * E8a: the requests of the park: `answered` when each has its answer, `canceled` when one was canceled (it never
   * gets an answer: the answer route needs an open request), else `waiting`.
   */
  private async parkState(id: string, park: SessionPark): Promise<"waiting" | "answered" | "canceled"> {
    const requests = await this.store.parkRequests(id, park.requestIds);
    if (requests.some((request) => request.status === "canceled")) return "canceled";
    return requests.every((request) => request.status === "resolved") ? "answered" : "waiting";
  }

  /**
   * E8a: a request of the park was canceled, not answered. The harness that asked is gone, and a continuation with no
   * answer lets the agent guess (as the 0.33.0 park did with the default of the form): the prompt ends instead
   * (canceled, reason `parked`, with a notice), as an interrupt of a parked prompt. A queued prompt then runs.
   */
  private async endCanceledPark(id: string, park: SessionPark): Promise<void> {
    const events = await this.store.interruptProcessingPrompt(id, park.promptId, PARKED_INTERRUPT, "A question of the parked prompt was canceled, not answered. The prompt ended without its answer: send it again to continue.");
    if (events.length) await this.changed(id, events);
    await this.dispatch(id);
  }

  /** Send the stored answers that the harness of the prompt did not get yet (E2: after `hello`; E8a: after a failed park). */
  private async deliverAnswers(id: string, promptId: string): Promise<void> {
    for (const { requestId, resolution } of await this.store.undeliveredRequestAnswers(id, promptId)) {
      const commandId = newCommandId();
      if (this.hub.sendBridge(id, { type: "request.resolve", commandId, requestId, resolution })) {
        await this.store.markRequestDelivered(id, requestId);
        this.rememberPending(commandId, { sessionId: id, type: "request.resolve" });
      }
    }
  }

  /**
   * E8a: after the park, stop the harness and the bridge (`shutdown`, reason `park`), then the sandbox (the disk stays).
   * An answer that came meanwhile resumes the session (after the stop: the start wakes it again).
   */
  private async stopParked(id: string, sandboxId: string, host: SandboxHost): Promise<void> {
    const stopped = await this.sendAndWait(id, { type: "shutdown", commandId: newCommandId(), reason: "park" }, 30_000);
    if (!stopped.ok) console.error(`the bridge of the parked session ${id} did not stop (${stopped.error ?? "no reason"}); the sandbox stops`);
    let park = await this.store.parkOf(id);
    if (!park) return;
    if ((await this.parkState(id, park)) !== "waiting") return this.resumeParked(id, park, host);
    try {
      await host.stopSandbox!(sandboxId);
    } catch (error) {
      // The keep-alive does not run for a parked session: Azure suspends the sandbox after 15 minutes anyway.
      await this.notice(id, `The parked sandbox did not stop: ${message(error)}. It suspends by itself later.`, "error");
    }
    park = await this.store.parkOf(id);
    if (park && (await this.parkState(id, park)) !== "waiting") await this.resumeParked(id, park, host);
  }

  /**
   * E8a: when every request of the park has its answer, continue the parked prompt: `prompt.resume` to a connected
   * bridge, else start the sandbox (a `wake`, or a `revive` with no compute); the `hello` of its bridge sends it. With
   * no way to start it here, a notice says how. The park ends when the continuation starts (`turn.started`). A
   * canceled request ends the prompt (`endCanceledPark`).
   */
  private async resumeParked(id: string, park: SessionPark, host?: SandboxHost): Promise<void> {
    const state = await this.parkState(id, park);
    if (state === "canceled") return this.endCanceledPark(id, park);
    if (state !== "answered") return;
    if (this.hub.hasBridge(id)) {
      const content = continuationText(await this.store.parkRequests(id, park.requestIds));
      if (this.hub.sendBridge(id, { type: "prompt.resume", commandId: park.resumeCommandId, promptId: park.promptId, content })) {
        this.rememberPending(park.resumeCommandId, { sessionId: id, type: "prompt.resume", promptId: park.promptId });
      }
      return;
    }
    const session = await this.store.sessionById(id);
    if (!session || (await this.wakeSandbox(session, session.ownerUserId, host))) return;
    // A sandbox that runs with no bridge (the stop did not happen): start the bridge.
    if (this.startBridgeIn && session.currentSandboxId) {
      await this.restartBridge(id, this.sessionUser(session), session);
      return;
    }
    await this.notice(id, "The parked question has its answer. Start the sandbox (sand start) to continue the task.", "info");
  }

  /**
   * Queue the failed last prompt again, optionally with a different model. The receipt and the fixed client request
   * ID of the new prompt (`retry:<prompt>`) make sure that the prompt runs one more time only.
   */
  private async retry(request: Request, session: Session, user: SessionUser, promptId: string): Promise<Response> {
    const body = await parse(request, RetryPromptBody);
    const id = session.id;
    if (session.status === "archived") throw new SessionApiError(409, "conflict", "the session is archived");
    return this.command(id, body.clientRequestId, async () => {
      const failure = await this.store.lastFailure(id);
      if (!failure || failure.promptId !== promptId) {
        throw new SessionApiError(409, "conflict", "only the last prompt can be retried, and only if it failed");
      }
      if (body.model) {
        await this.checkModel(user.id, session.harness, body.model);
        await this.chooseModel(id, body.model);
      }
      const { prompt } = await this.store.queuePrompt(id, { clientRequestId: `retry:${promptId}`, content: failure.content, intent: "queue", author: actorOf(user), source: sourceOf(user), actorName: user.host?.actorName ?? undefined, via: user.via });
      await this.changed(id, [], true);
      await this.dispatch(id);
      return { prompt };
    }, 202);
  }

  /** The list of the models of a person, or null. A failure of the list is not a failure of the request. */
  private async modelList(userId: string, harness: string): Promise<ModelList | null> {
    if (!this.models) return null;
    try {
      return await this.models(userId, harness);
    } catch (error) {
      console.error(`the model list failed: ${error instanceof Error && error.name === "AbortError" ? "upstream fetch was aborted" : error instanceof Error ? error.message : "unknown error"}`);

      return null;
    }
  }

  /** 400 if the control plane knows the models of the person and the model is not one of them. */
  private async checkModel(userId: string, harness: string, model: string): Promise<void> {
    const list = await this.modelList(userId, harness);
    if (list && !list.models.some((entry) => entry.id === model)) {
      throw new SessionApiError(400, "model_not_available", `the model "${model}" is not available for your account${list.error ? `: ${list.error}` : ""}`);
    }
  }

  /** Keep the model that the person selected, and send it to the bridge if it can take it now. */
  private async chooseModel(id: string, model: string): Promise<string> {
    const commandId = newCommandId();
    await this.changed(id, await this.store.setModelChoice(id, { model, status: "pending", commandId }));
    await this.sendChoice(id);
    return commandId;
  }

  /**
   * Send the pending model choice to the bridge: only one time, and not in a turn (the next turn gets the model).
   * The bridge runs the commands in sequence, and the prompt waits in `dispatch`, thus the model comes first.
   */
  private async sendChoice(id: string): Promise<void> {
    const choice = await this.store.modelChoice(id);
    if (!choice || choice.status !== "pending" || !choice.commandId || this.pending.has(choice.commandId)) return;
    if (!this.hub.hasBridge(id)) return;
    const session = await this.store.sessionById(id);
    if (!session || session.status === "running") return;
    if (this.hub.sendBridge(id, { type: "configure", commandId: choice.commandId, model: choice.model })) {
      this.rememberPending(choice.commandId, { sessionId: id, type: "configure", model: choice.model });

    }
  }
  /** Persist the requested mode, auto-resolve visible approvals when the bridge is absent, and configure live if present. */
  private async chooseApprovalMode(id: string, approvalMode: ApprovalMode, actor: string, via?: string | null): Promise<string> {
    const commandId = newCommandId();
    await this.changed(id, await this.store.setApprovalModeChoice(id, { approvalMode, status: "pending", commandId }));
    if (approvalMode === "auto" && !this.hub.hasBridge(id)) {
      for (const { request } of await this.store.openRequests(id)) {
        if (request.kind !== "permission") continue;
        const events = await this.store.resolveRequest(id, request.id, actor, { type: "allow_once" }, via);
        if (events) await this.changed(id, events);
      }
    }
    if (this.hub.sendBridge(id, { type: "configure", commandId, approvalMode })) {
      this.rememberPending(commandId, { sessionId: id, type: "configure", approvalMode });
    }
    return commandId;
  }

  private async approvalModeAnswer(id: string, commandId: string, approvalMode: ApprovalMode, ok: boolean, _error?: string): Promise<void> {
    const choice = await this.store.approvalModeChoice(id);
    if (choice.approvalMode !== approvalMode || (choice.commandId && choice.commandId !== commandId)) return;
    if (ok) {
      if (choice.status !== "applied") await this.changed(id, await this.store.setApprovalModeChoice(id, { approvalMode, status: "applied" }));
      return;
    }
    await this.changed(id, await this.store.setApprovalModeChoice(id, { approvalMode, status: "rejected", error: "the agent refused the approval mode" }));
  }


  /** The config the adapter reported, with the model and approval choices of the person. */
  private async configOf(id: string) {
    const [config, choice, approval] = await Promise.all([this.store.config(id), this.store.modelChoice(id), this.store.approvalModeChoice(id)]);
    return {
      ...(config ?? { models: [] }),
      ...(choice ? { desiredModel: choice.model, configStatus: choice.status, ...(choice.error ? { configError: choice.error } : {}) } : {}),
      approvalMode: approval.approvalMode,
      approvalStatus: approval.status,
      ...(approval.error ? { approvalError: approval.error } : {}),
    };
  }

  private async search(url: URL, user: SessionUser): Promise<Response> {
    const q = url.searchParams.get("q")?.trim();
    if (!q) throw new SessionApiError(400, "invalid", "give the search text in the parameter q");
    const hits = await this.store.search(user.id, q, {
      projectId: url.searchParams.get("project") ?? undefined,
      harness: url.searchParams.get("harness") ?? undefined,
      limit: numberParam(url, "limit"),
    });
    return Response.json({ hits });
  }

  private async import(request: Request, user: SessionUser): Promise<Response> {
    const body = await parse(request, ImportBody);
    if (body.end < body.offset) throw new SessionApiError(400, "invalid", "end must not be less than offset");
    const result = await this.store.importPart(user.id, user.tenant, body);
    if (result.applied) await this.changed(result.session.id, [], true);
    return Response.json(result, { status: result.applied ? 201 : 200 });
  }

  // ---------------------------------------------------------------- the streams

  /**
   * The stream of one session. The cursor is `Last-Event-ID` or `?after=`. The stream sends the events after the
   * cursor from the store, then the new events. A client that is too far behind gets `resync`.
   */
  private sessionStream(request: Request, url: URL, session: Session, user: SessionUser): Response {
    const after = Number(request.headers.get("last-event-id") ?? url.searchParams.get("after") ?? 0);
    if (!Number.isInteger(after) || after < 0) throw new SessionApiError(400, "invalid", "the cursor must be a sequence number");
    const id = session.id;
    return sseResponse((send, close) => {
      const untrack = this.track(user, close);
      let cursor = after;
      let pumping = false;
      let again = false;
      let ready = false;
      let waitingEvents = false;
      let waitingStatus: Extract<SessionSignal, { kind: "status" }> | undefined;

      const pump = async () => {
        if (pumping) return void (again = true);
        pumping = true;
        try {
          do {
            again = false;
            for (;;) {
              const events = await this.store.eventsAfter(id, cursor, 500);
              for (const event of events) {
                cursor = event.seq;
                send({ id: event.seq, event: event.type, data: event });
              }
              if (events.length < 500) break;
            }
          } while (again);
        } finally {
          pumping = false;
        }
      };
      const deliver = (signal: SessionSignal) => {
        if (signal.kind === "events") return void pump().catch(close);
        const { kind, ...data } = signal;
        send({ event: kind, data });
      };
      const stop = this.hub.onSession(id, (signal) => {
        if (ready) return deliver(signal);
        if (signal.kind === "events") waitingEvents = true;
        else if (signal.kind === "status") waitingStatus = signal;
      });

      void (async () => {
        // A revoke between the check of the call and the track: the stream ends now.
        if (!(await this.allowed(user))) return close();
        const now = await this.store.sessionById(id);
        if (!now) return close();
        if (now.lastSeq < after) {
          // The cursor is from a different store, or it is wrong. The client must get the snapshot again.
          send({ event: "resync", data: { lastSeq: now.lastSeq } });
          return close();
        }
        if (now.lastSeq - after > this.resyncGap) {
          send({ event: "resync", data: { lastSeq: now.lastSeq } });
          return close();
        }
        await pump();
        send({ event: "status", data: { status: now.status, attention: now.attention, statusVersion: now.statusVersion } });
        ready = true;
        for (const draft of this.hub.draftsOf(id)) deliver(draft);
        if (waitingEvents) void pump().catch(close);
        if (waitingStatus) deliver(waitingStatus);
      })().catch(close);

      return () => {
        untrack();
        stop();
      };
    }, this.heartbeatMs);
  }

  /**
   * Keep an open stream, thus a revoke or a removed person can end it (`closeStreams`). The stream of a service ends
   * at the end of its token (docs/service-callers.md). Returns the function that forgets the stream.
   */
  private track(user: SessionUser, close: () => void): () => void {
    const key = user.id.toLowerCase();
    const entry: OpenStream = { via: user.via ?? null, origin: user.origin ?? null, close };
    let set = this.streams.get(key);
    if (!set) this.streams.set(key, (set = new Set()));
    set.add(entry);
    const left = user.until ? user.until - Date.now() : null;
    const timer = left === null ? undefined : setTimeout(close, Math.max(0, left));
    return () => {
      clearTimeout(timer);
      set.delete(entry);
      if (set.size === 0 && this.streams.get(key) === set) this.streams.delete(key);
    };
  }

  /**
   * End the open streams of a person: all, or only those on the grant of one app (`origin`): the streams of that
   * service, and those of an agent host that acts for the person with that app first in `x-via` (R-7).
   */
  closeStreams(userId: string, origin?: string): void {
    const set = this.streams.get(userId.toLowerCase());
    if (!set) return;
    for (const entry of [...set]) if (origin === undefined || (entry.origin ?? entry.via) === origin) entry.close();
  }

  /**
   * A service may no longer act for the person (a revoke of the grant of `appId`): the client streams and the bridge
   * streams of the sessions on that grant end: those of the service, and those that an agent host made for the person
   * with the service first in `x-via` (R-7). A bridge that connects again is refused while the grant does not hold
   * (docs/service-callers.md).
   */
  async closeService(userId: string, appId: string): Promise<void> {
    this.closeStreams(userId, appId);
    for (const id of await this.store.sessionIdsOfOrigin(userId, appId)) this.hub.closeBridge(id);
  }

  /**
   * A sandbox was deleted, or a service lost it (`via`: only the sessions of that service): its sessions lose it,
   * are archived, and their bridge streams end (docs/service-callers.md). Returns their IDs.
   */
  /**
   * Release the compute of the chat session of a sandbox before a move (docs/session-state.md, section 5):
   *
   * 1. Hold the queue: the session becomes "moving", and new prompts wait.
   * 2. Wait for the turn to end (or interrupt it).
   * 3. Take the final checkpoint. If it fails, the session continues in the sandbox.
   * 4. Stop the harness and the bridge.
   *
   * The caller then stops the source sandbox (the fence) and makes the target. The first bridge in the target restores
   * the checkpoint, and its `hello` releases the queue. `abort` releases the queue at once.
   * A second request finds the session "moving" and does the steps again: each step is safe to do again.
   */
  async releaseSandbox(
    userId: string,
    sandboxId: string,
    options: { interrupt?: boolean; waitSeconds?: number; abort?: boolean; archived?: boolean } = {},
  ): Promise<{ sessionId: string | null; checkpoint: { id: string; at: string } | null }> {
    const id = await this.store.chatSessionOnSandbox(userId, sandboxId);
    const session = id ? await this.store.getSession(userId, id) : null;
    if (!id || !session) return { sessionId: null, checkpoint: null };
    const latest = async () => {
      const checkpoint = await this.store.latestCheckpoint(id);
      return checkpoint ? { id: checkpoint.id, at: checkpoint.at } : null;
    };
    if (session.status === "archived") {
      // Only the retirement of an archived sandbox: the session stays archived (no "moving", no notice). It refuses
      // prompts; a bridge that still runs takes the final checkpoint and stops.
      if (!options.archived || options.abort) return { sessionId: null, checkpoint: null };
      if (this.hub.hasBridge(id) && !(await this.store.processingPrompt(id))) {
        const saved = await this.sendAndWait(id, { type: "checkpoint", commandId: newCommandId() }, 180_000);
        if (!saved.ok) throw new SessionApiError(409, "checkpoint_failed", `the final checkpoint failed: ${saved.error ?? "no reason"}`);
        await this.sendAndWait(id, { type: "shutdown", commandId: newCommandId(), reason: "move" }, 30_000);
      } else if (this.hub.hasBridge(id)) {
        throw new SessionApiError(409, "turn_running", "the turn of the archived session did not end");
      }
      return { sessionId: id, checkpoint: await latest() };
    }
    const release = async (text: string) => {
      if ((await this.store.sessionById(id))?.status !== "moving") return;
      await this.store.setRuntime(id, { status: "idle" });
      await this.notice(id, text, "info");
      await this.dispatch(id);
    };
    if (options.abort) {
      await release("The move stopped. The session continues in its sandbox.");
      return { sessionId: id, checkpoint: await latest() };
    }
    if (this.hub.hasBridge(id)) {
      if (session.status !== "moving") await this.notice(id, "Moving the session. New prompts wait in the queue. The move starts when the turn ends.", "info");
      const until = Date.now() + Math.max(0, options.waitSeconds ?? 600) * 1000;
      let interrupted = false;
      for (;;) {
        const busy = await this.store.processingPrompt(id);
        if (!busy) {
          await this.store.setRuntime(id, { status: "moving" });
          await this.changed(id, []);
          // A prompt that started before the hold: wait for it too.
          if (!(await this.store.processingPrompt(id))) break;
          continue;
        }
        if (Date.now() > until) {
          await release("The move did not start: the turn did not end. The session continues in its sandbox.");
          throw new SessionApiError(409, "turn_running", "the turn of the session did not end; wait, or interrupt it (sand move --interrupt)");
        }
        if (options.interrupt && !interrupted && this.hub.hasBridge(id)) {
          interrupted = true;
          await this.notice(id, "The move interrupts the turn. The work of the interrupted tool can be incomplete.", "info");
          this.send(id, { type: "turn.interrupt", commandId: newCommandId() });
        }
        await Bun.sleep(1_000);
      }
      const saved = await this.sendAndWait(id, { type: "checkpoint", commandId: newCommandId() }, 180_000);
      if (!saved.ok) {
        await release(`The move did not start: the final checkpoint failed (${saved.error ?? "no reason"}). The session continues in its sandbox.`);
        throw new SessionApiError(409, "checkpoint_failed", `the final checkpoint failed: ${saved.error ?? "no reason"}; the sandbox did not move`);
      }
      // The harness stops. The stop of the sandbox after this is the fence: the source cannot write again.
      await this.sendAndWait(id, { type: "shutdown", commandId: newCommandId(), reason: "move" }, 30_000);
    } else if (session.parked) {
      // E8a: a parked session has its checkpoint (of the park) and stays parked: the answer continues it on the target.
    } else if (session.status !== "moving") {
      // No bridge: the last checkpoint counts (a bridge takes one when it stops).
      await this.store.setRuntime(id, { status: "moving" });
      await this.changed(id, []);
    }
    const checkpoint = await latest();
    await this.notice(id, checkpoint ? `Saved at ${checkpoint.at}. The session continues after the move.` : "The session has no checkpoint. Its workspace does not move.", checkpoint ? "info" : "error");
    return { sessionId: id, checkpoint };
  }

  /** Send a command to the bridge and wait for its result. No bridge, or no result in time: not ok. */
  private async sendAndWait(id: string, message: BridgeDown & { commandId: string }, timeoutMs: number): Promise<{ ok: boolean; error?: string }> {
    const { promise, resolve } = Promise.withResolvers<{ ok: boolean; error?: string }>();
    this.waiters.set(message.commandId, resolve);
    try {
      this.send(id, message);
    } catch (error) {
      this.waiters.delete(message.commandId);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const timer = setTimeout(() => resolve({ ok: false, error: "the bridge gave no answer in time" }), timeoutMs);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      this.waiters.delete(message.commandId);
    }
  }

  /** The chat session of a sandbox that is not archived, or null. */
  async chatSessionOfSandbox(userId: string, sandboxId: string): Promise<Session | null> {
    const id = await this.store.chatSessionOnSandbox(userId, sandboxId);
    return id ? await this.store.getSession(userId, id) : null;
  }

  async sandboxRemoved(userId: string, sandboxId: string, options: { via?: string; reason?: string } = {}): Promise<string[]> {
    const ids = await this.store.detachSandbox(userId, sandboxId, options);
    for (const id of ids) {
      this.hub.closeBridge(id);
      await this.changed(id, []);
    }
    return ids;
  }

  /** The stream of the session list of one person: `session.changed`. */
  private async listStream(user: SessionUser, labels: Record<string, string>): Promise<Response> {
    await this.syncTerminals(user);
    const wanted = Object.entries(labels);
    return sseResponse((send, close) => {
      const untrack = this.track(user, close);
      const stop = this.hub.onList(user.id, (signal) => {
        // `?label=k=v` (repeatable): only the sessions that have all the labels.
        if (wanted.some(([key, value]) => signal.labels?.[key] !== value)) return;
        send({ event: "session.changed", data: signal });
      });
      void this.allowed(user).then((ok) => ok || close(), close);
      return () => {
        untrack();
        stop();
      };
    }, this.heartbeatMs);
  }

  // ---------------------------------------------------------------- the bridge

  /** The paths under `/bridge/v1`. The caller is a sandbox; the session must be the session of that sandbox. */
  async bridge(request: Request, parts: string[], sandboxId: string, userId: string): Promise<Response> {
    const [, version, area, rawId, action] = parts;
    if (version !== "v1" || area !== "sessions" || !rawId || parts.length !== 5) throw new SessionApiError(404, "not_found", "no such path");
    const id = decodePathParameter(rawId);
    const session = await this.store.sessionById(id);
    // The owner is part of the binding: a sandbox ID alone does not give the session of another person.
    if (!session || session.currentSandboxId !== sandboxId || session.ownerUserId !== userId) throw new SessionApiError(404, "not_found", "no such session for this sandbox");
    // A session of a service runs only in a sandbox of that service, and only while the service may act for the
    // person (docs/service-callers.md).
    if (session.via) {
      const sandbox = (await this.sandboxes?.(userId))?.find((entry) => entry.sandboxId === sandboxId);
      if (!sandbox || sandbox.via !== session.via || !(await this.allowed(this.sessionUser(session)))) {
        throw new SessionApiError(404, "not_found", "no such session for this sandbox");
      }
    }
    if (action === "commands" && request.method === "GET") return this.commands(session);
    if (action === "events" && request.method === "POST") return Response.json(await this.bridgeUp(session, await parse(request, BridgeUpBatch)));
    if (action === "files" && request.method === "PUT") return this.bridgeFile(session, request);
    if (action === "files" && request.method === "GET") return this.bridgeFileRead(session, request);
    if (action === "restore" && request.method === "GET") return Response.json(await this.restorePlan(session));
    if (action === "checkpoints" && request.method === "POST") return this.bridgeCheckpoint(session, await parse(request, CheckpointManifest));
    // E6: the harness settings before the bridge starts the harness (docs/elicitation.md, section 3.4): with the route
    // `off`, the bridge starts omp with no `ask` tool. An older control plane answers 404; the bridge then starts omp as before.
    if (action === "harness" && request.method === "GET") return Response.json({ questions: { route: session.questions?.route ?? "human" } });
    throw new SessionApiError(404, "not_found", "no such path");
  }

  /**
   * `PUT /bridge/v1/sessions/{id}/files?key=<area>/<path>&offset=<n>`: the bridge keeps a part of a file outside the
   * sandbox (docs/session-state.md). The body is at most 8 MiB. The answer has the new size. A wrong offset gets 409
   * with the size that the store has; the bridge then continues from there or starts the file again.
   *
   * - `&total=<n>` for an object: the full size. If the store has the object with this size, the answer is 200 and the
   *   control plane writes nothing. Thus a retry never truncates an object that an older checkpoint names.
   * - A sealed file (`sealed/<sha256>`): one part at the offset 0, at most 1 MiB, and the SHA-256 of the body must be
   *   the key. The control plane seals it before the write. The answer has the plain size.
   */
  private async bridgeFile(session: Session, request: Request): Promise<Response> {
    if (!this.files) throw new SessionApiError(501, "not_implemented", "this control plane keeps no session files");
    const url = new URL(request.url);
    const key = url.searchParams.get("key") ?? "";
    const offset = Number(url.searchParams.get("offset"));
    const totalParam = url.searchParams.get("total");
    const total = totalParam === null ? null : Number(totalParam);
    if (!validFileKey(key)) throw new SessionApiError(400, "invalid", "the file key is not permitted");
    if (!Number.isSafeInteger(offset) || offset < 0) throw new SessionApiError(400, "invalid", "the offset must be a whole number, 0 or more");
    if (total !== null && (!Number.isSafeInteger(total) || total < 0)) throw new SessionApiError(400, "invalid", "the total must be a whole number, 0 or more");
    const sealed = key.startsWith("sealed/");
    const limit = sealed ? MAX_SEALED_FILE : MAX_FILE_PART;
    const length = Number(request.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(length) && length > limit) throw new SessionApiError(413, "too_large", `a part of a file is at most ${limit} bytes`);
    const data = new Uint8Array(await request.arrayBuffer());
    if (data.length > limit) throw new SessionApiError(413, "too_large", `a part of a file is at most ${limit} bytes`);
    const sizes = await this.fileSizesOf(session.id);
    if (key.startsWith("objects/") && offset === 0 && total !== null && sizes.get(key) === total) return Response.json({ size: total });
    if (sealed) return this.bridgeSealed(session, key, offset, data, sizes);
    let used = 0;
    for (const [other, size] of sizes) if (other !== key) used += size;
    if (used + offset + data.length > this.filesMaxBytes) {
      throw new SessionApiError(413, "too_large", `the files of a session are at most ${this.filesMaxBytes} bytes`);
    }
    try {
      const size = await this.files.write(session.id, key, offset, data);
      sizes.set(key, size);
      return Response.json({ size });
    } catch (error) {
      if (error instanceof FileOffsetConflict) {
        sizes.set(key, error.size);
        return Response.json({ error: { code: "conflict", message: "the offset is not the end of the file" }, size: error.size }, { status: 409 });
      }
      throw error;
    }
  }

  /**
   * `GET /bridge/v1/sessions/{id}/files?key=<key>`: the bytes of one file of the session, for a restore
   * (docs/session-state.md, section 5). The control plane opens a sealed file first: only the current sandbox of the
   * same owner gets it (see `bridge`).
   */
  private async bridgeFileRead(session: Session, request: Request): Promise<Response> {
    if (!this.files) throw new SessionApiError(501, "not_implemented", "this control plane keeps no session files");
    const key = new URL(request.url).searchParams.get("key") ?? "";
    if (!validFileKey(key)) throw new SessionApiError(400, "invalid", "the file key is not permitted");
    const stream = await this.files.read(session.id, key);
    if (!stream) throw new SessionApiError(404, "not_found", "the store does not have this file");
    if (!key.startsWith("sealed/")) return new Response(stream, { headers: { "content-type": "application/octet-stream" } });
    if (!this.sealer) throw new SessionApiError(501, "not_implemented", "this control plane has no seal key");
    const text = await new Response(stream).text();
    const plain = Buffer.from(await this.sealer.open(text, sealContext(session, key.slice("sealed/".length))), "base64");
    return new Response(plain, { headers: { "content-type": "application/octet-stream" } });
  }

  /**
   * `GET /bridge/v1/sessions/{id}/restore`: the restore plan for a new bridge (docs/session-state.md, section 5). It
   * has the last checkpoint, the native session, and the tool calls after the checkpoint (their outcome is unknown).
   */
  private async restorePlan(session: Session): Promise<RestorePlan> {
    const checkpoint = await this.store.latestCheckpoint(session.id);
    const after = await this.store.itemsAfter(session.id, checkpoint?.manifest.bridgeSeq ?? 0);
    return { checkpoint, native: session.native ?? null, toolsAfter: after.tools, itemsAfter: after.items, process: await this.store.highestProcess(session.id) };
  }

  private async bridgeSealed(session: Session, key: string, offset: number, data: Uint8Array, sizes: Map<string, number>): Promise<Response> {
    if (!this.sealer) throw new SessionApiError(501, "not_implemented", "this control plane has no seal key");
    if (offset !== 0) throw new SessionApiError(400, "invalid", "a sealed file goes in one part, at the offset 0");
    const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    if (`sealed/${hash}` !== key) throw new SessionApiError(400, "invalid", "the SHA-256 of the body is not the key");
    if ((sizes.get(key) ?? 0) > 0) return Response.json({ size: data.length });
    let total = 0;
    for (const size of sizes.values()) total += size;
    const text = new TextEncoder().encode(await this.sealer.seal(Buffer.from(data).toString("base64"), sealContext(session, hash)));
    if (total + text.length > this.filesMaxBytes) throw new SessionApiError(413, "too_large", `the files of a session are at most ${this.filesMaxBytes} bytes`);
    sizes.set(key, await this.files!.write(session.id, key, 0, text));
    return Response.json({ size: data.length });
  }

  /**
   * `POST /bridge/v1/sessions/{id}/checkpoints`: the bridge commits a checkpoint (docs/session-state.md, section 3).
   * The control plane checks that the store has each file of the manifest with its size, and that it has the Sand
   * events until `bridgeSeq`. Then it stores the manifest in one transaction. A missing file gets 409.
   */
  private async bridgeCheckpoint(session: Session, manifest: CheckpointManifest): Promise<Response> {
    if (!this.files) throw new SessionApiError(501, "not_implemented", "this control plane keeps no session files");
    if (manifest.bridgeSeq > (await this.store.bridgeSeq(session.id))) {
      return Response.json({ error: { code: "events_pending", message: "the control plane does not have the events of the checkpoint yet" } }, { status: 409 });
    }
    // A new list, not the cache: the checkpoint is the commit point.
    const sizes = new Map((await this.files.list(session.id)).map((file) => [file.key, file.size]));
    this.fileSizes.set(session.id, sizes);
    const missing: string[] = [];
    const need = (key: string, size: number | null, atLeast = false) => {
      const have = sizes.get(key);
      if (have === undefined || (size !== null && (atLeast ? have < size : have !== size))) missing.push(key);
    };
    for (const file of manifest.native) {
      if (file.hash) need(`objects/${file.hash}`, file.size);
      else need(`native/${file.path}`, file.size, true);
    }
    for (const repo of manifest.repos) {
      need(`objects/${repo.bundle}`, repo.bundleSize);
      if (repo.index) need(`objects/${repo.index}`, repo.indexSize);
    }
    for (const file of manifest.files) {
      if (file.secret) need(`sealed/${file.hash}`, null);
      else need(`objects/${file.hash}`, file.size);
    }
    if (missing.length) {
      return Response.json(
        { error: { code: "missing_files", message: `the store does not have ${missing.length} files of the checkpoint` }, missing: missing.slice(0, 20) },
        { status: 409 },
      );
    }
    const saved = await this.store.saveCheckpoint(session.id, { manifest, sandboxId: session.currentSandboxId });
    await this.changed(session.id, saved.events);
    return Response.json({ id: saved.id, at: saved.at });
  }

  private async fileSizesOf(sessionId: string): Promise<Map<string, number>> {
    let sizes = this.fileSizes.get(sessionId);
    if (!sizes) {
      sizes = new Map((await this.files!.list(sessionId)).map((file) => [file.key, file.size]));
      this.fileSizes.set(sessionId, sizes);
    }
    return sizes;
  }

  private commands(session: Session): Response {
    const id = session.id;
    return sseResponse((send, close) => {
      const detach = this.hub.attachBridge(id, { send: (message) => send({ event: message.type, data: message }), close });
      void this.store.bridgeSeq(id).then((acked) => send({ event: "welcome", data: { type: "welcome", ackedBridgeSeq: acked, repos: true } }), close);
      return () => {
        detach();
        if (this.hub.hasBridge(id)) return;
        this.clearPending(id);

        // In the background, but `settled` waits for it: the write must not outlive the plane (a remote store keeps the
        // transaction of a process that ended open until its stream expires).
        this.later(this.store
          .append(id, [{ type: "bridge.disconnected", actor: "control", data: {} }])
          .then(async (events) => {
            await this.changed(id, events);
            void this.recoverProcessing();
          })
          .catch((error) => console.error(`cannot record the end of a bridge stream: ${error instanceof Error ? error.message : "unknown error"}`)));
      };
    }, this.heartbeatMs);
  }

  /** Apply the messages of a bridge in their sequence. Returns the last stored `bridgeSeq`. */
  private async bridgeUp(session: Session, batch: { messages: BridgeUp[] }): Promise<{ ackedBridgeSeq: number }> {
    const id = session.id;
    let acked = await this.store.bridgeSeq(id);
    let run: Extract<BridgeUp, { type: "event" }>[] = [];
    const flush = async () => {
      if (!run.length) return;
      const result = await this.store.bridgeEvents(id, run);
      run = [];
      acked = result.ackedBridgeSeq;
      await this.changed(id, result.events);
      // E6: a request that opened may have an escalate time: set the timer to the next one.
      if (result.events.some((event) => event.type === "request.opened")) void this.enforceLimits();
      this.hub.sendBridge(id, { type: "ack", bridgeSeq: acked });
    };
    let hello = false;
    let helloProcess: number | undefined;
    let harnessRestarted = false;
    for (const message of batch.messages) {
      if (message.type === "event") {
        run.push(message);
        continue;
      }
      await flush();
      switch (message.type) {
        case "hello": {
          hello = true;
          helloProcess = message.process;
          this.bridgeInfo.set(id, {
            version: message.bridgeVersion ?? null, image: message.image && /^\d+$/.test(message.image) ? Number(message.image) : null, features: message.features ?? [],
          });
          }
          const previousProcess = message.process === undefined ? null : await this.store.bridgeProcess(id);
          if (message.process !== undefined && previousProcess !== message.process) harnessRestarted = true;
          {
            // New compute after an image roll that still has the old recipe: the image of the deploy is old (not pushed).
            // No more rolls of this session from this control plane process.
            const image = this.bridgeInfo.get(id)!.image;
            const last = this.bridgeUpdates.get(id);
            if (this.imageRoll && last?.version === `image:${this.imageRoll.recipe}` && image !== null && image < this.imageRoll.recipe && harnessRestarted) {
              last.at = Number.POSITIVE_INFINITY;
              console.error(`the image roll of session ${id} gave recipe ${image}, not ${this.imageRoll.recipe}: push the base image of the deploy`);
            }
          await this.bridgeRepos(session, message.repos);
          await this.store.setRuntime(id, { capabilities: message.capabilities, native: message.native ?? undefined });
          const events = await this.store.append(id, [{
            type: "bridge.connected",
            actor: "bridge",
            data: {
              harness: message.harness,
              harnessVersion: message.harnessVersion,
              capabilities: message.capabilities,
              ...(message.process === undefined ? {} : { process: message.process }),
            },
          }]);
          await this.changed(id, events);
          break;
        }
        case "draft":
          this.hub.emitSession(id, {
            kind: "draft",
            promptId: message.promptId ?? null,
            itemId: message.itemId,
            itemKind: message.kind === "reasoning" ? "reasoning" : "assistant_message",
            text: message.text,
          });
          break;
        case "command.result": {
          const waiter = this.waiters.get(message.commandId);
          if (waiter) {
            this.waiters.delete(message.commandId);
            waiter({ ok: message.ok, error: message.error });
          }
          const command = this.pending.get(message.commandId);
          this.pending.delete(message.commandId);
          if (command?.type === "turn.interrupt" && command.promptId && command.process !== undefined && message.ok) {
            await this.changed(id, await this.store.markBridgeInterruptSent(id, command.promptId, command.process));
            break;
          }
          if (command?.type === "configure" && command.model) {
            await this.modelAnswer(id, message.commandId, command.model, message.ok, message.error);
            break;
          }
          if (command?.type === "configure" && command.approvalMode) {
            await this.approvalModeAnswer(id, message.commandId, command.approvalMode, message.ok, message.error);
            break;
          }
          if (message.ok || !command) break;
          const events = await this.store.append(id, [{ type: "notice", actor: "bridge", data: { type: "notice", level: "error", message: `the command ${command.type} failed: ${message.error ?? "no reason"}` } }]);
          await this.changed(id, events);
          if ((command.type === "prompt.start" || command.type === "prompt.resume") && command.promptId) {
            // The turn did not start. The end event fails the prompt, thus the queue can continue.
            const failed = await this.store.append(id, [{ type: "turn.failed", actor: "control", promptId: command.promptId, data: { type: "turn.failed", turnId: message.commandId, message: message.error ?? "the bridge did not start the prompt" } }]);
            await this.changed(id, failed);
          }
          break;
        }
        case "repos":
          // The list at the end of a turn (R13): display only, as in `hello`. An empty list empties the report.
          await this.bridgeRepos(session, message.repos, true);
          break;
        case "heartbeat":
        case "boot":
          break;
      }
    }
    await flush();
    // E8a: a parked prompt has no harness by design: a new harness process continues it (`afterHello`).
    if (harnessRestarted && !(await this.store.parkOf(id))) {
      const prompt = await this.store.processingPrompt(id);
      if (prompt) await this.interruptLostPrompt(id, prompt.id, "The harness restarted while this prompt was processing. The prompt was interrupted; its work may be incomplete.");
    }
    if (hello) await this.afterHello(id, helloProcess, harnessRestarted);
    // The first bridge after a move (a new harness process, after the restore) releases the queue, one time.
    if (hello && harnessRestarted && (await this.store.sessionById(id))?.status === "moving") {
      await this.store.setRuntime(id, { status: "idle" });
      await this.changed(id, []);
    }
    await this.dispatch(id);
    return { ackedBridgeSeq: acked };
  }

  /**
   * The repositories that the bridge found in the workspace folders of its sandbox (0.9.6; again at each turn end
   * since R13). The agent controls this data, so it is DISPLAY ONLY: it is stored apart
   * (session_reported_repositories), shown after the keys of the owner and of the Git proxy, and never read by the
   * GitHub authorization or inherited by a new session. The `hello` of a bridge with no repository changes nothing;
   * the `repos` message (`empty: true`) can empty the list. A failure here must not stop the bridge, thus it is only logged.
   */
  private async bridgeRepos(session: Session, repos: string[] | undefined, empty = false): Promise<void> {
    if (!repos || (repos.length === 0 && !empty)) return;
    try {
      if (await this.store.reportSessionRepos(session.id, repos.map((repo) => ({ repo })))) await this.changed(session.id, []);
    } catch (error) {
      console.error(`the repositories of the bridge were not stored: ${error instanceof Error && error.name === "AbortError" ? "upstream fetch was aborted" : error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  /**
   * The Git proxy saw a sandbox of a person read a repository (R13). Its open sessions get the key as "used"
   * (display, grouping and search; not a grant). True: the first read of this key by the sandbox (the caller writes
   * the audit record once).
   */
  async gitRead(userId: string, sandboxId: string, host: string, repo: string): Promise<boolean> {
    const { first, sessions } = await this.store.recordGitRead(userId, sandboxId, host, repo);
    for (const id of sessions) await this.changed(id, []);
    return first;
  }

  /**
   * The relay saw the Git host create or update a pull request for the chat session `sessionId` of a sandbox
   * (docs/git.md, "The pull requests of a session"; src/control/pull-requests.ts). The store keeps it; a new one also
   * writes the feed row `pull_request.opened`. The streams of the session get its new state.
   */
  async pullRequestSeen(sessionId: string, sandboxId: string, kind: "create" | "update", pr: PullRequestRecord): Promise<"opened" | "updated" | null> {
    const result = await this.store.recordPullRequest(sessionId, sandboxId, kind, pr);
    if (result) await this.changed(sessionId, []);
    return result;
  }

  /**
   * The repositories of a sandbox that its owner declares (0.9.6): the Git remotes of its `--from` checkouts, as keys.
   * They go to the sandbox record of that person, and to each session of that person on the sandbox that has no repository.
   */
  async setSandboxRepos(userId: string, sandboxId: string, repos: { repo: string; baseBranch?: string }[]): Promise<void> {
    for (const id of await this.store.setSandboxRepos(userId, sandboxId, repos)) await this.changed(id, []);
  }

  /** The answer of the harness to a model choice. A different later choice makes an old answer void. */
  private async modelAnswer(id: string, commandId: string, model: string, ok: boolean, error?: string): Promise<void> {
    const choice = await this.store.modelChoice(id);
    if (!choice || choice.model !== model) return;
    // A send again after a new connection has no command ID in the choice: it confirms the model, or rejects it.
    if (choice.commandId && choice.commandId !== commandId) return;
    if (ok) {
      if (choice.status !== "applied") await this.changed(id, await this.store.setModelChoice(id, { model, status: "applied" }));
      return;
    }
    const reason = error ?? "no reason";
    await this.changed(id, await this.store.setModelChoice(id, { model, status: "rejected", error: reason }));
    await this.notice(id, `The agent did not accept the model ${model}: ${reason}. Select a different model. The prompt stays in the queue.`, "error");
  }

  /**
   * After a new connection: send again the prompt in progress if its turn did not start, and the answers that
   * the bridge did not get. The bridge ignores a `prompt.start` with a prompt ID that it knows.
   */
  private async afterHello(id: string, process: number | undefined, harnessRestarted: boolean): Promise<void> {
    if (process !== undefined) {
      const promptId = await this.store.pendingBridgeInterrupt(id, process);
      if (promptId) {
        const commandId = newCommandId();
        if (this.hub.sendBridge(id, { type: "turn.interrupt", commandId })) {
          this.pending.set(commandId, { sessionId: id, type: "turn.interrupt", promptId, process });
        }
      }
    }
    // A new bridge or a new harness process does not know the model choice: send it again, before a prompt.
    const choice = await this.store.modelChoice(id);
    if (choice?.status === "pending" && choice.commandId) this.pending.delete(choice.commandId);
    if (choice?.status === "applied" && this.hub.hasBridge(id)) {
      const commandId = newCommandId();
      if (this.hub.sendBridge(id, { type: "configure", commandId, model: choice.model })) {
        this.pending.set(commandId, { sessionId: id, type: "configure", model: choice.model });
      }
    }
    const approval = await this.store.approvalModeChoice(id);
    const approvalCommandId = approval.status === "pending" && approval.commandId ? approval.commandId : newCommandId();
    if (approval.status !== "pending" || !approval.commandId) {
      await this.changed(id, await this.store.setApprovalModeChoice(id, { approvalMode: approval.approvalMode, status: "pending", commandId: approvalCommandId }));
    }
    this.pending.delete(approvalCommandId);
    if (this.hub.sendBridge(id, { type: "configure", commandId: approvalCommandId, approvalMode: approval.approvalMode })) {
      this.rememberPending(approvalCommandId, { sessionId: id, type: "configure", approvalMode: approval.approvalMode });
    }
    // E8a: a parked harness forgot its requests: the answers go in the continuation, not one by one.
    const parked = await this.store.parkOf(id);
    if (parked) return this.resumeParked(id, parked);
    if (!harnessRestarted && process !== undefined) {
      const prompt = await this.store.processingPrompt(id);
      if (prompt) await this.deliverAnswers(id, prompt.id);
    }
    const session = await this.store.sessionById(id);
    const prompt = await this.store.processingPrompt(id);
    if (session && prompt && session.status !== "running") {
      this.send(id, { type: "prompt.start", commandId: newCommandId(), promptId: prompt.id, content: prompt.content, author: prompt.author }, prompt.id);
    }
  }

  /** Start the next prompt of the queue if the session can take it. */
  private async dispatch(id: string): Promise<void> {
    if (!this.hub.hasBridge(id)) return;
    const session = await this.store.sessionById(id);
    if (!session || (session.status !== "idle" && session.status !== "failed")) return;
    // The model first: a queued prompt waits for the answer to the model choice, and after a refusal it waits for a
    // different model. Thus a prompt never runs with a model that the person did not select.
    const choice = await this.store.modelChoice(id);
    if (choice?.status === "pending") return this.sendChoice(id);
    if (choice?.status === "rejected") return;
    // A safe point: no turn runs. An old image or an old bridge updates first; the queue waits for the update.
    if (await this.imageRollDue(id, session)) {
      this.later(this.rollImage(id, session).catch((error) => console.error(`the image roll failed: ${error instanceof Error ? error.message : String(error)}`)));
      return;
    }
    if (await this.bridgeUpdateDue(id)) {
      this.later(this.updateBridge(id).catch((error) => console.error(`the bridge update failed: ${error instanceof Error ? error.message : String(error)}`)));
      return;
    }
    const started = await this.store.startNextPrompt(id);
    if (!started) return;
    await this.changed(id, started.events);
    const { prompt } = started;
    this.send(id, { type: "prompt.start", commandId: newCommandId(), promptId: prompt.id, content: prompt.content, author: prompt.author }, prompt.id);
  }

  // ---------------------------------------------------------------- bridge update

  /**
   * The connected bridge of the session is older than the release of this control plane, its image can run the new
   * bridge, and no try for this version was in the last hour. Only a session that this control plane can start a bridge for.
   */
  private async bridgeUpdateDue(id: string): Promise<{ from: string | null; to: string } | null> {
    if (!this.bridgeRelease || !this.startBridgeIn) return null;
    const info = this.bridgeInfo.get(id);
    if (!info || info.image === null) return null;
    const release = await this.bridgeRelease().catch(() => null);
    if (!release || info.version === release.version || info.image < release.minImage) return null;
    const last = this.bridgeUpdates.get(id);
    if (last && last.version === release.version && Date.now() - last.at < this.bridgeUpdateRetryMs) return null;
    return { from: info.version, to: release.version };
  }

  /**
   * Update the bridge at a safe point (no turn runs): hold the queue ("moving"), stop the harness and the bridge, and
   * start the bridge again. `sand-bridge-start` downloads the new bridge, which resumes the session file of the
   * harness; its hello (a new harness process) releases the queue. A failure releases the queue: the session continues.
   */
  private async updateBridge(id: string): Promise<void> {
    const due = await this.bridgeUpdateDue(id);
    const session = await this.store.sessionById(id);
    if (!due || !session || session.status !== "idle" || (await this.store.processingPrompt(id))) return;
    this.bridgeUpdates.set(id, { version: due.to, at: Date.now() });
    await this.store.setRuntime(id, { status: "moving" });
    await this.changed(id, []);
    // A prompt that started before the hold: no update now.
    if (await this.store.processingPrompt(id)) {
      this.bridgeUpdates.delete(id);
      await this.releaseUpdate(id, null);
      return;
    }
    await this.notice(id, `Updating the agent bridge to ${due.to}. New prompts wait in the queue.`, "info");
    const stopped = await this.sendAndWait(id, { type: "shutdown", commandId: newCommandId(), reason: "update" }, 30_000);
    if (!stopped.ok) return this.releaseUpdate(id, `The bridge update did not start (${stopped.error ?? "no answer"}). The session continues.`);
    // The old bridge takes its final checkpoint and stops; `sand-bridge-start` answers "running" until then.
    const until = Date.now() + this.bridgeUpdateWaitMs;
    // The old bridge closes its stream after the result.
    while (Date.now() < until && this.hub.hasBridge(id)) await Bun.sleep(100);
    if (this.hub.hasBridge(id)) return this.releaseUpdate(id, "The bridge update did not start: the old bridge did not stop. The session continues.");
    this.bridgeInfo.delete(id);
    while (Date.now() < until && !this.hub.hasBridge(id)) {
      const current = await this.store.sessionById(id);
      if (!current || current.status !== "moving") return;
      try {
        await this.startBridgeIn!(current.ownerUserId, current);
      } catch {
        // The sandbox can be busy for a moment; try again.
      }
      for (let i = 0; i < 10 && !this.hub.hasBridge(id); i++) await Bun.sleep(500);
    }
    if (!this.hub.hasBridge(id)) {
      await this.releaseUpdate(id, "The bridge did not start again after the update. The next prompt starts it.");
      return;
    }
    // The hello of the new bridge releases the queue. A bridge with the same process number (no restart) does not:
    // release it here after a short wait.
    for (let i = 0; i < 20 && (await this.store.sessionById(id))?.status === "moving"; i++) await Bun.sleep(250);
    await this.releaseUpdate(id, null);
    const info = this.bridgeInfo.get(id);
    if (info && info.version === due.to) await this.notice(id, `The agent bridge is now ${due.to}${due.from ? ` (was ${due.from})` : ""}.`, "info");
    else await this.notice(id, `The bridge update did not complete: the sandbox runs ${info?.version ?? "the bridge of its image"}. It tries again later.`, "info");
  }

  /** The sandbox of the session runs an image recipe older than the control plane, and it can roll. One try an hour. */
  private async imageRollDue(id: string, session: Session): Promise<boolean> {
    const info = this.bridgeInfo.get(id);
    if (!this.imageRoll || !info || info.image === null || info.image >= this.imageRoll.recipe || !session.currentSandboxId) return false;
    const key = `image:${this.imageRoll.recipe}`;
    const last = this.bridgeUpdates.get(id);
    if (last && last.version === key && Date.now() - last.at < this.bridgeUpdateRetryMs) return false;
    return this.imageRoll.due(session.ownerUserId, session.currentSandboxId).catch(() => false);
  }

  /**
   * Move the sandbox to the current image at a safe point: the retirement (final checkpoint, the harness stops, the
   * compute goes) and new compute, whose bridge restores the session and releases the queue.
   */
  private async rollImage(id: string, session: Session): Promise<void> {
    const recipe = this.imageRoll!.recipe;
    this.bridgeUpdates.set(id, { version: `image:${recipe}`, at: Date.now() });
    const from = this.bridgeInfo.get(id)?.image;
    await this.notice(id, `Moving the sandbox to the new image (recipe ${from ?? "?"} to ${recipe}). The session continues after the move; new prompts wait in the queue.`, "info");
    try {
      await this.imageRoll!.roll(session.ownerUserId, session.currentSandboxId!);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.releaseUpdate(id, `The move to the new image did not complete (${message}). The session continues; it tries again later.`);
    }
  }

  private async releaseUpdate(id: string, text: string | null): Promise<void> {
    if ((await this.store.sessionById(id))?.status === "moving") {
      await this.store.setRuntime(id, { status: "idle" });
      await this.changed(id, []);
    }
    if (text) await this.notice(id, text, "info");
    await this.dispatch(id);
  }

  // ---------------------------------------------------------------- shared

  /** Send a command to the bridge. 409 if no bridge is connected. */
  private send(id: string, message: BridgeDown & { commandId: string }, promptId?: string): string {
    if (!this.hub.sendBridge(id, message)) throw new SessionApiError(409, "no_bridge", "the session has no connected bridge");
    this.rememberPending(message.commandId, { sessionId: id, type: message.type, promptId });
    return message.commandId;
  }

  private rememberPending(commandId: string, pending: { sessionId: string; type: BridgeDown["type"]; promptId?: string; model?: string; approvalMode?: ApprovalMode }): void {
    if (!this.pending.has(commandId) && this.pending.size >= MAX_PENDING_COMMANDS) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
    this.pending.set(commandId, pending);
  }

  private clearPending(sessionId: string): void {
    for (const [commandId, pending] of this.pending) if (pending.sessionId === sessionId) this.pending.delete(commandId);
  }

  /** Run a command once for each client request ID. A repeat gets the stored result. */
  private async command(key: string, clientRequestId: string, run: () => Promise<unknown>, status = 200): Promise<Response> {
    const stored = await this.store.receipt(key, clientRequestId);
    if (stored !== null) return Response.json(stored, { status });
    const result = await run();
    await this.store.putReceipt(key, clientRequestId, result);
    return Response.json(result, { status });
  }

  /** Tell the streams about new events and the new status. */
  private async changed(id: string, events: SessionEvent[], wake = false): Promise<void> {
    if (events.length || wake) {
      const items = events.filter((event) => event.type === "item.upsert").map((event) => event.itemId!).filter(Boolean);
      if (events.some((event) => TURN_END.has(event.type))) this.hub.clearDrafts(id);
      else if (items.length) this.hub.clearDrafts(id, items);
      this.hub.emitSession(id, { kind: "events", lastSeq: events.at(-1)?.seq ?? 0 });
    }
    const session = await this.store.sessionById(id);
    if (!session) return;
    this.hub.emitSession(id, { kind: "status", status: session.status, attention: session.attention, statusVersion: session.statusVersion });
    if (session.via) for (const wake of this.serviceWaiters.get(session.via) ?? []) wake();
    this.hub.emitList(session.ownerUserId, { id, ...(Object.keys(session.labels).length ? { labels: session.labels } : {}), status: session.status, attention: session.attention, statusVersion: session.statusVersion, lastSeq: session.lastSeq });
  }
}

/**
 * E8a: the text of the continuation of a parked prompt (docs/elicitation.md, section 3.5). The answers have the shape of
 * the result of the omp `ask` tool: the values by field name for a form; else by the text (or header) of each question,
 * a list for a question with more than one choice. `via` on an answer: a service answered ("the caller").
 */
export function continuationText(requests: (Pick<OpenRequest, "request" | "resolution"> & { via: string | null })[]): string {
  const calls = [...new Set(requests.map(({ request }) => request.toolCallItemId).filter((id): id is string => !!id))];
  const answers: Record<string, string | string[]> = {};
  for (const { request, resolution } of requests) {
    if (resolution?.type !== "answer") continue;
    if (resolution.fields) {
      Object.assign(answers, resolution.fields);
      continue;
    }
    (request.questions ?? []).forEach((question, index) => {
      const values = resolution.values[index] ?? [];
      answers[question.header ?? question.text] = question.multiSelect || values.length > 1 ? values : (values[0] ?? "");
    });
  }
  const call = calls.length === 0 ? "Your `ask` call shows" : calls.length === 1 ? `Your \`ask\` call ${calls[0]} shows` : `Your \`ask\` calls ${calls.join(", ")} show`;
  return [
    `[sand] This sandbox was suspended while your question waited, and omp started again. ${call} "outcome unknown": that is the restart, not a failure. The answer of ${requests.some((entry) => entry.via) ? "the caller" : "the owner"} is:`,
    JSON.stringify(answers),
    "Continue the task with this answer. Do not ask the same question again.",
  ].join("\n");
}

/**
 * A sandbox name from the first words of a text: lowercase, a-z, 0-9, and "-", start with a letter, max 30
 * characters. No words: "chat". A name is not unique (0.20.0), thus there is no "-2": the sandbox ID tells two
 * sandboxes with the same name apart.
 */
export function nameFromText(text: string): string {
  const words = text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  let base = "";
  for (const word of words.slice(0, 4)) {
    const next = base ? `${base}-${word}` : word;
    if (next.length > 30) break;
    base = next;
  }
  if (!base && words[0]) base = words[0].slice(0, 30);
  return base.replace(/^[^a-z]+/, "").replace(/-+$/, "") || "chat";
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The authenticated data of a sealed file: it opens only for the same owner, session, and content. */
export const sealContext = (session: Pick<Session, "ownerUserId" | "id">, hash: string) => `${session.ownerUserId}/session/${session.id}/sealed/${hash}`;

const newCommandId = () => `cmd_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

const TERMINAL_PROMPT_STATUS: Partial<Record<Prompt["status"], true>> = { completed: true, failed: true, canceled: true };

function numberParam(url: URL, name: string): number | undefined {
  const value = url.searchParams.get(name);
  if (value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new SessionApiError(400, "invalid", `${name} must be a whole number`);
  return parsed;
}

/** The `label=k=v` query values (repeatable, all must match). A bad value is a 400. */
function labelFilter(url: URL): Record<string, string> {
  try {
    return parseLabelFilter(url.searchParams.getAll("label"));
  } catch (error) {
    throw new SessionApiError(400, "invalid", message(error));
  }
}

async function parse<T extends z.ZodType>(request: Request, schema: T): Promise<z.infer<T>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw new SessionApiError(400, "invalid", "the body must be JSON");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new SessionApiError(400, "invalid", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "not valid"}`);
  }
  return result.data;
}
