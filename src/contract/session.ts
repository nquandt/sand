/**
 * The session contract (docs/ui-architecture.md, sections 6 to 9). Preview.
 *
 * Zod schemas of the transcript items, the adapter events, the bridge messages, the REST bodies,
 * and the stream. The control plane, the bridge, the CLI, and the web client use these types.
 * A change here is a change of the wire format: keep old fields readable.
 */
import { z } from "zod";
import { isRepoKey, MAX_REPOS } from "@sand/repo-key";

// ---------------------------------------------------------------- the transcript

export const ToolDetail = z.discriminatedUnion("type", [
  z.object({ type: z.literal("shell"), command: z.string(), cwd: z.string().optional(), output: z.string().optional(), exitCode: z.number().int().optional() }),
  z.object({ type: z.literal("read"), path: z.string() }),
  z.object({ type: z.literal("edit"), path: z.string(), diff: z.string().optional() }),
  z.object({ type: z.literal("write"), path: z.string() }),
  z.object({ type: z.literal("search"), query: z.string(), resultCount: z.number().int().optional() }),
  z.object({ type: z.literal("fetch"), url: z.string() }),
  z.object({ type: z.literal("other"), title: z.string().optional(), input: z.unknown().optional(), output: z.unknown().optional() }),
]);
export type ToolDetail = z.infer<typeof ToolDetail>;

export const NativeHandle = z.object({ harness: z.string(), version: z.literal(1), data: z.unknown() });
export type NativeHandle = z.infer<typeof NativeHandle>;

const RunStatus = z.enum(["running", "completed", "failed", "canceled"]);

export const Item = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user_message"), id: z.string(), text: z.string(), author: z.string().optional(), promptId: z.string().optional() }),
  z.object({ kind: z.literal("assistant_message"), id: z.string(), text: z.string() }),
  z.object({ kind: z.literal("reasoning"), id: z.string(), text: z.string() }),
  z.object({
    kind: z.literal("tool_call"), id: z.string(), name: z.string(), status: RunStatus,
    detail: ToolDetail, error: z.string().optional(), parentItemId: z.string().optional(),
  }),
  z.object({
    kind: z.literal("todo"), id: z.string(),
    entries: z.array(z.object({ text: z.string(), group: z.string().optional(), status: z.enum(["pending", "in_progress", "completed"]) })),
  }),
  z.object({
    kind: z.literal("subagent"), id: z.string(), agent: z.string().optional(), title: z.string().optional(),
    parentItemId: z.string().optional(), native: NativeHandle.optional(), status: RunStatus,
  }),
  z.object({ kind: z.literal("background_job"), id: z.string(), label: z.string(), parentItemId: z.string().optional(), status: RunStatus }),
  z.object({ kind: z.literal("compaction"), id: z.string(), status: z.enum(["running", "completed"]) }),
  /** A line of the control plane in the transcript, for example "Making the sandbox". Not from the agent. */
  z.object({ kind: z.literal("notice"), id: z.string(), text: z.string(), level: z.enum(["info", "error"]) }),
]);
export type Item = z.infer<typeof Item>;
export type ItemKind = Item["kind"];

export const FormField = z.object({
  name: z.string(), label: z.string(), kind: z.enum(["choice", "text"]), multi: z.boolean(), required: z.boolean(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(), other: z.boolean(), multiline: z.boolean(), defaults: z.array(z.string()),
});
export const AgentRequest = z.object({
  id: z.string(),
  toolCallItemId: z.string().optional(),
  kind: z.enum(["permission", "question", "choice", "plan"]),
  title: z.string(),
  options: z.array(z.string()).optional(),
  allowOther: z.boolean().optional(),
  questions: z.array(z.object({
    id: z.string(), header: z.string().optional(), text: z.string(), options: z.array(z.string()), multiSelect: z.boolean(),
    /** The values that the card shows as chosen at the start: preselected options, or the text of a prefilled field. */
    defaults: z.array(z.string()).optional(),
    /** True: an empty answer is valid (a text field, or a checkbox group with no minimum). */
    optional: z.boolean().optional(),
  })).optional(),
  form: z.object({ html: z.string().max(64 * 1024).optional(), fields: z.array(FormField) }).optional(),
});
export type FormField = z.infer<typeof FormField>;
export type AgentRequest = z.infer<typeof AgentRequest>;

export const RequestDecision = z.discriminatedUnion("type", [
  z.object({ type: z.literal("allow_once") }),
  z.object({ type: z.literal("allow_session") }),
  z.object({ type: z.literal("deny"), message: z.string().optional() }),
  z.object({
    type: z.literal("answer"), values: z.array(z.array(z.string())),
    fields: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
  }),
]);
export type RequestDecision = z.infer<typeof RequestDecision>;

export const ApprovalMode = z.enum(["auto", "ask"]);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

/**
 * E6 (docs/elicitation.md, section 3.4): who learns of a question of the agent first and who may answer it. `parent`:
 * the caller that made the session (it, and the owner, may answer and escalate). `human`: the owner only. `off`: the
 * agent has no `ask` tool and is told to decide or report.
 */
export const QuestionRoute = z.enum(["parent", "human", "off"]);
export type QuestionRoute = z.infer<typeof QuestionRoute>;
/** E6: the escalate timer of a person's CLI that is the parent (`sand new --prompt`): 30 minutes. A service sets its own. */
export const PERSON_PARENT_ESCALATE_AFTER_SECONDS = 30 * 60;
/** E6: the longest `escalateAfterSeconds`: 7 days. */
export const MAX_ESCALATE_AFTER_SECONDS = 7 * 24 * 60 * 60;
/** E6: the most characters of an escalation note. */
export const MAX_ESCALATE_NOTE = 1000;
/** E6: the `questions` of a create or a PATCH. Each field is optional; a PATCH changes only the fields it has. */
export const QuestionsInput = z.object({
  route: QuestionRoute.optional(),
  /** Route `parent`: an open request escalates to the owner after this many seconds. Null: no timer. */
  escalateAfterSeconds: z.number().int().positive().max(MAX_ESCALATE_AFTER_SECONDS).nullable().optional(),
}).strict();
export type QuestionsInput = z.infer<typeof QuestionsInput>;
/** E6: the setting of a session as the control plane keeps it. */
export const SessionQuestions = z.object({
  route: QuestionRoute,
  escalateAfterSeconds: z.number().int().nullable(),
  /** The principal that made the session: `user:<oid>`, `agent:<identity>` or `service:<app ID>`. Null: unknown (a session from before E6). */
  parent: z.string().nullable(),
});
export type SessionQuestions = z.infer<typeof SessionQuestions>;

export const SessionConfigState = z.object({
  model: z.string().optional(), mode: z.string().optional(), thinking: z.string().optional(),
  models: z.array(z.object({ id: z.string(), label: z.string(), resolved: z.string().optional(), effortLevels: z.array(z.string()).optional() })),
  modes: z.array(z.string()).optional(),
  thinkingLevels: z.array(z.string()).optional(),
  /** The session's tool-approval policy, selected by its owner. Missing on old adapter data means "auto". */
  approvalMode: ApprovalMode.optional(),
  approvalStatus: z.enum(["pending", "applied", "rejected"]).optional(),
  approvalError: z.string().optional(),
  /**
   * 0.9.3, optional: the model that the person selected, and the answer of the harness. The control plane adds these
   * fields to the snapshot; an adapter does not send them. `model` is the model that the harness reported last.
   * "pending": the harness did not accept the model yet; the queued prompt waits. "applied": the harness accepted it.
   * "rejected": the harness refused it; `configError` tells why, and the queued prompt waits for a different model.
   */
  desiredModel: z.string().optional(),
  configStatus: z.enum(["pending", "applied", "rejected"]).optional(),
  configError: z.string().optional(),
});
export type SessionConfigState = z.infer<typeof SessionConfigState>;

export const Capability = z.enum([
  "prompt.image", "prompt.steer", "prompt.command", "prompt.queue",
  "session.resume", "session.replay", "session.configure",
  "permission", "question", "plan.approval",
  "todo", "subagent", "subagent.events", "usage.tokens", "usage.context", "compaction",
  "config.thinking", "background_jobs",
]);
export type Capability = z.infer<typeof Capability>;

// ---------------------------------------------------------------- the adapter events (section 8)

export const AdapterEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turn.started"), turnId: z.string(), origin: z.enum(["prompt", "agent"]), promptId: z.string().optional() }),
  z.object({ type: z.literal("turn.completed"), turnId: z.string(), stopReason: z.enum(["end", "max_tokens", "refusal", "other"]) }),
  z.object({ type: z.literal("turn.failed"), turnId: z.string(), message: z.string(), code: z.string().optional() }),
  z.object({ type: z.literal("turn.canceled"), turnId: z.string() }),
  /**
   * E8a (docs/elicitation.md, section 3.5): the bridge stopped the harness for a park. The turn waits for the answers of
   * `requestIds`: the prompt and the requests stay open, and the answers come back in a continuation prompt.
   */
  z.object({ type: z.literal("turn.parked"), turnId: z.string(), requestIds: z.array(z.string()) }),
  z.object({ type: z.literal("item.text.delta"), itemId: z.string(), kind: z.enum(["assistant", "reasoning"]), text: z.string() }),
  z.object({ type: z.literal("item.upsert"), item: Item }),
  z.object({ type: z.literal("request.opened"), request: AgentRequest }),
  z.object({ type: z.literal("request.closed"), requestId: z.string(), outcome: z.enum(["allowed", "denied", "answered", "canceled"]) }),
  z.object({
    type: z.literal("usage"), scope: z.enum(["call", "turn", "session"]), model: z.string().optional(),
    inputTokens: z.number().optional(), outputTokens: z.number().optional(),
    cacheReadTokens: z.number().optional(), cacheWriteTokens: z.number().optional(), costUsd: z.number().optional(),
    contextUsed: z.number().optional(), contextSize: z.number().optional(),
  }),
  z.object({ type: z.literal("session.settled") }),
  z.object({ type: z.literal("config.changed"), config: SessionConfigState }),
  z.object({ type: z.literal("native.changed"), native: NativeHandle }),
  z.object({ type: z.literal("git.state"), repo: z.string(), branch: z.string(), headSha: z.string(), dirty: z.boolean() }),
  z.object({ type: z.literal("notice"), level: z.enum(["info", "warning", "error"]), message: z.string() }),
  z.object({ type: z.literal("runtime.exited"), code: z.number().int().nullable(), message: z.string().optional() }),
]);
export type AdapterEvent = z.infer<typeof AdapterEvent>;
export type AdapterEventType = AdapterEvent["type"];

// ---------------------------------------------------------------- the session (section 6)

export const SessionStatus = z.enum(["starting", "idle", "running", "paused", "moving", "failed", "archived"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

/**
 * S5: why the control plane ended a session (docs/control-plane.md, "Session deadline and turn limit"). `deadline`:
 * `limits.timeoutSeconds` passed. `turn_limit`: the agent asked for one more model request than `limits.maxTurns`.
 */
export const SessionEndReason = z.enum(["deadline", "turn_limit"]);
export type SessionEndReason = z.infer<typeof SessionEndReason>;
/** S5: the largest `limits.timeoutSeconds` when the deployment sets none (SAND_SESSION_MAX_TIMEOUT_SECONDS): 24 hours. */
export const DEFAULT_SESSION_MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
/** S5: the largest `limits.maxTurns` when the deployment sets none (SAND_SESSION_MAX_TURNS). */
export const DEFAULT_SESSION_MAX_TURNS = 1000;
/** S5: the limits of a session as the control plane keeps them. */
export const SessionLimits = z.object({
  /** The absolute end (ISO 8601, UTC): the create time plus `timeoutSeconds`. Null: no deadline. */
  deadlineAt: z.string().nullable(),
  /** The most model requests of the agent. Null: no turn limit. */
  maxTurns: z.number().int().nullable(),
  /** The model requests of the agent so far (each request through the gateway of the control plane). */
  turns: z.number().int(),
});
export type SessionLimits = z.infer<typeof SessionLimits>;
/**
 * R-15: the Git and pull-request policy of a session (docs/git.md, "The policy of a session"). It can only narrow what
 * the deployment (protected branches, the repository list) and the identity or login already allow, never widen it.
 * - `git`: `none` (no clone, fetch or push), `read` (clone and fetch, no push), `push-branch` (also a push, but only to
 *   branches under `branchPrefix`, never the default branch, no tag). Not there: no limit of the session.
 * - `branchPrefix`: with `push-branch` only, and required with it: for example `agent/footing/`. It ends with `/`.
 * - `pullRequest`: `none` (no pull-request write tool), `draft` (a new pull request must be a draft), `open` (any new
 *   pull request). Merge tools are refused with each value. Not there: no limit of the session.
 * - `feeds` (docs/package-feeds.md, section 5.2): the names of the feeds that the sandbox can keep; `[]` gives none. A
 *   name that the catalog does not have is no error: the policy only narrows. Not there: no limit of the session.
 * - `repositories` (S7, platform ADR 0015, decision 4): the repository keys that the Git proxy lets the sandbox clone,
 *   fetch and push, after the repository list of the deployment; another key is refused with no approval request. A
 *   key in the form of `@sand/repo-key`: `owner/name` (GitHub; also `github.com/owner/name`),
 *   `dev.azure.com/<org>/<project>/<repo>`, `<host>/<path>`. One repository each: no wildcard and no prefix (the
 *   deployment list has no wildcard either). At most `MAX_POLICY_REPOSITORIES`; `[]` gives none. Not there: no limit.
 *   Required, with `git`, on a session that an app-only service or an agent host makes for a person.
 */
export const SESSION_GIT_POLICIES = ["none", "read", "push-branch"] as const;
export const SESSION_PULL_REQUEST_POLICIES = ["none", "draft", "open"] as const;
export const SessionGitPolicy = z.enum(SESSION_GIT_POLICIES);
export type SessionGitPolicy = z.infer<typeof SessionGitPolicy>;
export const SessionPullRequestPolicy = z.enum(SESSION_PULL_REQUEST_POLICIES);
export type SessionPullRequestPolicy = z.infer<typeof SessionPullRequestPolicy>;
/** A branch prefix: letters, digits, `.`, `_`, `-` in parts separated by `/`, ending with `/`; at most 100 characters. */
export const BRANCH_PREFIX_PATTERN = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]{0,49}\/){1,5}$/;
/** S7: the most repositories in `policy.repositories` (the most repositories of a session, `MAX_REPOS`). */
export const MAX_POLICY_REPOSITORIES = MAX_REPOS;
export const SessionPolicy = z.object({
  git: SessionGitPolicy.optional(),
  branchPrefix: z.string().max(100).optional(),
  pullRequest: SessionPullRequestPolicy.optional(),
  feeds: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(50).optional(),
  repositories: z.array(z.string().max(300)).max(MAX_POLICY_REPOSITORIES).optional(),
}).strict();
export type SessionPolicy = z.infer<typeof SessionPolicy>;

/**
 * S7: the canonical form of an entry of `policy.repositories`, or null when it is not one repository key: the key
 * with its host, in lower case (`owner/name` and `github.com/owner/name` give `github.com/owner/name`). The Git proxy
 * compares the key of a request in the same form. No scheme, credential, wildcard or prefix of an owner.
 */
export function policyRepositoryKey(text: string): string | null {
  const value = text.trim();
  if (value !== text) return null;
  const key = value.replace(/^(?:www\.)?github\.com\//i, "");
  if (!isRepoKey(key)) return null;
  return (key.split("/").length === 2 ? `github.com/${key}` : key).toLowerCase();
}

/** S7: true when the repository key (the key of a Git request) is in `repositories`. */
export function policyHasRepository(repositories: string[], key: string): boolean {
  const wanted = policyRepositoryKey(key);
  return wanted !== null && repositories.some((entry) => policyRepositoryKey(entry) === wanted);
}

/** Why a session policy is not valid, or null. The create call answers 400 `invalid` with it. */
export function sessionPolicyProblem(policy: SessionPolicy): string | null {
  if (policy.git === undefined && policy.pullRequest === undefined && policy.feeds === undefined && policy.repositories === undefined) {
    return '"policy" needs "git", "pullRequest", "feeds" or "repositories"';
  }
  if (policy.feeds && new Set(policy.feeds).size !== policy.feeds.length) return '"policy.feeds" has a name two times';
  if (policy.repositories) {
    const seen = new Set<string>();
    for (const entry of policy.repositories) {
      if (entry.trim() === "") return '"policy.repositories" has an empty entry';
      const key = policyRepositoryKey(entry);
      if (!key) {
        return `"policy.repositories": ${JSON.stringify(entry.slice(0, 100))} is not a repository key (owner/name, dev.azure.com/<org>/<project>/<repo> or <host>/<path>; one repository, no wildcard, scheme or credential)`;
      }
      if (seen.has(key)) return `"policy.repositories" has ${key} two times`;
      seen.add(key);
    }
  }
  if (policy.git === "push-branch") {
    if (policy.branchPrefix === undefined) return '"policy.git": "push-branch" needs "policy.branchPrefix", for example "agent/<name>/"';
    const parts = policy.branchPrefix.split("/").slice(0, -1);
    if (!BRANCH_PREFIX_PATTERN.test(policy.branchPrefix) || parts.some((part) => part.endsWith(".lock") || part.endsWith(".") || part.includes(".."))) {
      return '"policy.branchPrefix" must be parts of letters, digits, ".", "_" and "-", each followed by "/" (for example "agent/footing/")';
    }
  } else if (policy.branchPrefix !== undefined) {
    return '"policy.branchPrefix" needs "policy.git": "push-branch"';
  }
  return null;
}

/**
 * The name of a Switchboard profile: exactly the pattern of Switchboard (its `PROFILE_NAME`, for the path
 * `/mcp/<profile>`), so that Sand never stores a profile that Switchboard refuses. A lower-case letter, then lower-case
 * letters, digits and `-`, at most 32 characters.
 */
export const SWITCHBOARD_PROFILE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const SwitchboardProfile = z.string().regex(SWITCHBOARD_PROFILE_PATTERN, {
  message: "a Switchboard profile name: a-z first, then a-z, 0-9 and -, at most 32 characters",
});

/** The order of the levels, from the narrowest. A field that is not there is no limit: wider than each level. */
const GIT_RANK: Record<SessionGitPolicy, number> = { none: 0, read: 1, "push-branch": 2 };
const PULL_REQUEST_RANK: Record<SessionPullRequestPolicy, number> = { none: 0, draft: 1, open: 2 };

/**
 * S7, the narrowing rule (platform ADR 0015, decision 4): why `next` would widen `current`, or null when it is the
 * same or narrower in each field. `current` null: the sandbox has no policy, thus each policy narrows it. A field that
 * `current` has and `next` leaves out widens: not there means no limit.
 */
export function policyWidening(current: SessionPolicy | null, next: SessionPolicy): string | null {
  if (!current) return null;
  const rank = <T extends string>(ranks: Record<T, number>, value: T | undefined) => (value === undefined ? Infinity : ranks[value]);
  const shown = (value: string | undefined) => (value === undefined ? "no limit" : `"${value}"`);
  if (rank(GIT_RANK, next.git) > rank(GIT_RANK, current.git)) {
    return `"policy.git" cannot go from ${shown(current.git)} to ${shown(next.git)}: a policy can only narrow`;
  }
  if (current.git === "push-branch" && next.git === "push-branch" && !(next.branchPrefix ?? "").startsWith(current.branchPrefix ?? "")) {
    return `"policy.branchPrefix" must stay under "${current.branchPrefix}": a policy can only narrow`;
  }
  if (rank(PULL_REQUEST_RANK, next.pullRequest) > rank(PULL_REQUEST_RANK, current.pullRequest)) {
    return `"policy.pullRequest" cannot go from ${shown(current.pullRequest)} to ${shown(next.pullRequest)}: a policy can only narrow`;
  }
  if (current.feeds) {
    const added = next.feeds ? next.feeds.filter((name) => !current.feeds!.includes(name)) : null;
    if (!added || added.length > 0) return `"policy.feeds" cannot add ${added ? added.join(", ") : "every feed"}: a policy can only narrow`;
  }
  if (current.repositories) {
    const added = next.repositories ? next.repositories.filter((entry) => !policyHasRepository(current.repositories!, entry)) : null;
    if (!added || added.length > 0) {
      return `"policy.repositories" cannot add ${added ? added.join(", ") : "every repository"}: a policy can only narrow`;
    }
  }
  return null;
}

export const Attention = z.enum(["none", "approval", "input", "review", "error"]);
export type Attention = z.infer<typeof Attention>;
export const SessionMode = z.enum(["chat", "terminal"]);
export type SessionMode = z.infer<typeof SessionMode>;
export const SessionSource = z.enum(["bridge", "capture"]);
export type SessionSource = z.infer<typeof SessionSource>;
export const PromptIntent = z.enum(["queue", "steer"]);
export type PromptIntent = z.infer<typeof PromptIntent>;
export const PromptStatus = z.enum(["queued", "processing", "completed", "failed", "canceled"]);
export type PromptStatus = z.infer<typeof PromptStatus>;

// ---------------------------------------------------------------- labels (docs/control-plane.md, "Session labels")

/** The most labels of one session. */
export const MAX_LABELS = 32;
export const MAX_LABEL_KEY = 63;
export const MAX_LABEL_VALUE = 256;
/** A key: lower case letters, digits, and `.`, `-`, `_`, `/` inside; it starts with a letter or digit. */
export const LABEL_KEY = /^[a-z0-9][a-z0-9._/-]*$/;
/** The prefix that only sand sets. A caller cannot set a label with it (it can read and filter on it). */
export const RESERVED_LABEL_PREFIX = "sand.";

/** A value has no control character. */
const hasControl = (text: string): boolean => [...text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

/** Why a key or value is not valid, or null. */
export function labelProblem(key: string, value: string): string | null {
  if (key.length > MAX_LABEL_KEY || !LABEL_KEY.test(key)) {
    return `label key "${key.slice(0, 40)}" must be 1-${MAX_LABEL_KEY} characters of a-z, 0-9, ".", "-", "_", "/", and start with a letter or digit`;
  }
  if (value.length > MAX_LABEL_VALUE || hasControl(value)) {
    return `the value of label "${key}" must be at most ${MAX_LABEL_VALUE} characters, with no control character`;
  }
  return null;
}

/** Opaque labels. Sand stores and filters them; it never interprets them. */
export const LabelMap = z.record(z.string(), z.string()).superRefine((labels, ctx) => {
  const keys = Object.keys(labels);
  if (keys.length > MAX_LABELS) ctx.addIssue({ code: "custom", message: `at most ${MAX_LABELS} labels` });
  for (const key of keys) {
    const problem = labelProblem(key, labels[key]!);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  }
});
export type LabelMap = z.infer<typeof LabelMap>;
/** The labels that a caller sets: no key with the reserved prefix. */
export const CallerLabels = LabelMap.superRefine((labels, ctx) => {
  for (const key of Object.keys(labels)) {
    if (key.startsWith(RESERVED_LABEL_PREFIX)) ctx.addIssue({ code: "custom", message: `the label prefix "${RESERVED_LABEL_PREFIX}" is only for sand (label "${key}")` });
  }
});

/**
 * The `label` query values (`k=v`, repeatable, all must match). Throws an Error for a bad value.
 * The key is the text before the first "=".
 */
export function parseLabelFilter(values: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const text of values) {
    const at = text.indexOf("=");
    if (at < 1) throw new Error(`label filter "${text.slice(0, 40)}" must be key=value`);
    const key = text.slice(0, at);
    const value = text.slice(at + 1);
    const problem = labelProblem(key, value);
    if (problem) throw new Error(problem);
    if (key in out && out[key] !== value) throw new Error(`label filter "${key}" has two values: no session can match`);
    out[key] = value;
  }
  if (Object.keys(out).length > MAX_LABELS) throw new Error(`at most ${MAX_LABELS} label filters`);
  return out;
}

/** True: the labels have each key of the filter with its value (an empty filter matches all). */
export function matchesLabels(labels: Record<string, string> | undefined, filter: Record<string, string>): boolean {
  return Object.entries(filter).every(([key, value]) => labels?.[key] === value);
}

/**
 * Sandbox labels (docs/control-plane.md, "Sandbox labels"): the rules of session labels. A caller sets no `sand.*`
 * key. Throws an Error with the first problem.
 */
export function callerLabels(value: unknown, where = "labels"): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`"${where}" must be an object of texts`);
  const result = CallerLabels.safeParse(value);
  if (!result.success) throw new Error(`"${where}": ${result.error.issues[0]?.message ?? "not valid"}`);
  return result.data;
}

/**
 * A change of sandbox labels (`PATCH /v1/sandboxes/{id}`): a text sets a label, null removes it, and a key that is not
 * in the change stays. The result has the rules of `callerLabels` (the `sand.*` labels of `current` stay as they are).
 */
export function patchLabels(current: Record<string, string>, change: unknown): Record<string, string> {
  if (typeof change !== "object" || change === null || Array.isArray(change)) throw new Error('"labels" must be an object of texts and nulls');
  const next = { ...current };
  for (const [key, value] of Object.entries(change as Record<string, unknown>)) {
    if (key.startsWith(RESERVED_LABEL_PREFIX)) throw new Error(`the label prefix "${RESERVED_LABEL_PREFIX}" is only for sand (label "${key}")`);
    if (value === null) delete next[key];
    else if (typeof value === "string") {
      const problem = labelProblem(key, value);
      if (problem) throw new Error(problem);
      next[key] = value;
    } else throw new Error(`the value of label "${key}" must be a text, or null to remove it`);
  }
  if (Object.keys(next).length > MAX_LABELS) throw new Error(`at most ${MAX_LABELS} labels`);
  return next;
}

/**
 * A pull request that the session opened (docs/git.md, "The pull requests of a session"). The control plane records it
 * from the answer of the Git host to a successful create tool call through the MCP relay; never from the text of the
 * agent. `repository` is a key of `@sand/repo-key`; `head` and `base` are branch names (no `refs/heads/`). `draft`,
 * `head` and `base` are null when the answer did not give them.
 */
export const SessionPullRequest = z.object({
  host: z.string(),
  repository: z.string(),
  number: z.number().int().positive(),
  url: z.string(),
  head: z.string().nullable(),
  base: z.string().nullable(),
  draft: z.boolean().nullable(),
  sandboxId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SessionPullRequest = z.infer<typeof SessionPullRequest>;

/** The most pull requests that the control plane records for one session. */
export const MAX_SESSION_PULL_REQUESTS = 100;

export const Session = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  ownerUserId: z.string(),
  visibility: z.enum(["private", "project"]),
  mode: SessionMode,
  source: SessionSource,
  harness: z.string(),
  status: SessionStatus,
  statusVersion: z.number().int(),
  attention: Attention,
  currentSandboxId: z.string().nullable(),
  backend: z.string(),
  capabilities: z.array(z.string()),
  native: NativeHandle.nullable(),
  /** 0.9.6: the repositories that the owner declared, in order, as keys (src/contract/repo.ts). Trusted. The session list groups by the first. */
  repos: z.array(z.string()).default([]),
  /**
   * The repositories that the Git proxy saw the sandbox of the session read (a clone or a fetch that worked), in the
   * order of the first read, without the keys of `repos` (docs/repositories-design.md, section 4). The control plane
   * saw them, but they are NOT grants: display, grouping and search only.
   */
  usedRepos: z.array(z.string()).default([]),
  /** The repositories that the bridge in the sandbox reported: agent data, untrusted, for display only. Without the keys of `repos` and `usedRepos`. */
  reportedRepos: z.array(z.string()).default([]),
  /** The app ID of the service that created the session for its owner (docs/service-callers.md). Null: the owner. */
  via: z.string().nullable().default(null),
  /**
   * The chain of services of a session that an agent host made with `x-via` (platform ADR 0015, decision 2; R-7):
   * principals, the origin first and the host last, for example `["service:<origin>", "service:<host>"]`. For a host
   * that acts for a person, the grant of the person to the first service holds. Null: no chain.
   */
  viaChain: z.array(z.string()).nullable().default(null),
  /** Opaque labels of the caller (and `sand.*` labels that sand sets). Sand never interprets the others. */
  labels: LabelMap.default({}),
  lastSeq: z.number().int(),
  lastReadSeq: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  /** The time of the last checkpoint (docs/session-state.md, section 3). Null: no checkpoint. */
  savedAt: z.string().nullable().default(null),
  /** S5: the deadline and the turn limit of the session. Null: the create call gave no `limits`. */
  limits: SessionLimits.nullable().default(null),
  /** S5: the control plane ended the session at a limit. The session is then archived and takes no prompt. Null: not ended. */
  ended: z.object({ reason: SessionEndReason, at: z.string() }).nullable().default(null),
  /** R-15: the Git and pull-request policy of the sandbox of the session (`policy` of the create call). Null: none. */
  policy: SessionPolicy.nullable().default(null),
  /**
   * The Switchboard profile of the session (`switchboardProfile` of the create call), fixed for its life. The relay
   * sends it as `x-sand-profile`. Null: none.
   */
  switchboardProfile: z.string().nullable().default(null),
  /**
   * E6: the routing of the questions of the agent (docs/elicitation.md, section 3.4). The control plane always sends it;
   * a session from before E6 has `parent` when it has `via` (a service or an agent host made it), else `human`.
   */
  questions: SessionQuestions.nullable().default(null),
  /**
   * E8a: the session is parked (docs/elicitation.md, section 3.5): a checkpoint, no harness, and a stopped sandbox while
   * the agent waits for the answers of the prompt `promptId`. The status is `paused`; an answer resumes it. Null: not parked.
   */
  parked: z.object({ at: z.string(), promptId: z.string() }).nullable().default(null),
  /**
   * The pull requests that the session opened, the oldest first (docs/git.md, "The pull requests of a session"). Sand
   * saw the answer of the Git host to each create; the text of the agent is not a source. An older control plane: [].
   */
  pullRequests: z.array(SessionPullRequest).default([]),
});
export type Session = z.infer<typeof Session>;

export const Prompt = z.object({
  id: z.string(), sessionId: z.string(), author: z.string(), source: z.string(), content: z.string(),
  intent: PromptIntent, clientRequestId: z.string(), status: PromptStatus, error: z.string().nullable(),
  createdAt: z.string(), startedAt: z.string().nullable(), completedAt: z.string().nullable(),
});
export type Prompt = z.infer<typeof Prompt>;

/** Maximum long-poll duration for a prompt wait request. Under the listener's 60 s idle timeout (src/control/listen.ts), so a poll ends with an answer and not with a closed socket. */
export const SESSION_PROMPT_WAIT_MAX_SECONDS = 25;
/** The result data of one prompt's final turn. Usage is null when the harness did not report it. */
export const PromptTurnResult = z.object({
  text: z.string().nullable(),
  model: z.string().nullable(),
  usage: z.object({ input: z.number(), output: z.number(), cost: z.number().nullable() }).nullable(),
  error: z.string().nullable(),
});
export type PromptTurnResult = z.infer<typeof PromptTurnResult>;

export const OpenRequest = z.object({
  id: z.string(), sessionId: z.string(), promptId: z.string().nullable(), request: AgentRequest,
  status: z.enum(["open", "resolved", "canceled"]), resolvedBy: z.string().nullable(),
  resolution: RequestDecision.nullable(), createdAt: z.string(), resolvedAt: z.string().nullable(),
  /** E6: the time of the escalation to the owner (by the parent or by the timer). Null: not escalated. */
  escalatedAt: z.string().nullable().default(null),
});
export type OpenRequest = z.infer<typeof OpenRequest>;
export const PromptWaitResponse = z.object({
  status: z.enum(["running", "done", "failed", "cancelled", "interrupted"]), prompt: Prompt,
  result: PromptTurnResult.optional(), bridge: z.boolean(), sessionStatus: SessionStatus,
  needsInput: z.boolean(), parked: z.boolean(), requests: z.array(OpenRequest),
  /** E6: the question route of the session. Not there: a control plane before E6. */
  route: QuestionRoute.optional(),
});
export type PromptWaitResponse = z.infer<typeof PromptWaitResponse>;


/**
 * The types of the control plane events in the log. The log also holds the adapter events
 * (except `item.text.delta`: the bridge sends drafts, not deltas).
 */
export const ControlEventType = z.enum([
  "session.created", "session.updated",
  "prompt.queued", "prompt.started", "prompt.completed", "prompt.canceled",
  "request.resolved", "bridge.connected", "bridge.disconnected", "bridge.recovery.started", "bridge.interrupt.sent",
  "session.saved",
  // S5: the control plane ended the session at a limit (data: reason, at, deadlineAt, maxTurns, turns).
  "session.ended",
  // E6: the parent or the escalate timer gave an open request to the owner (data: requestId, kind, by, note?, via?).
  "request.escalated",
  // E8a: the session is parked (data: promptId, requestIds, checkpointId, process).
  "session.parked",
]);
export type ControlEventType = z.infer<typeof ControlEventType>;

/** One durable record of the log of a session. */
export const SessionEvent = z.object({
  sessionId: z.string(),
  seq: z.number().int().positive(),
  id: z.string(),
  type: z.string(),
  itemId: z.string().nullable(),
  promptId: z.string().nullable(),
  actor: z.string(),
  data: z.unknown(),
  createdAt: z.string(),
});
export type SessionEvent = z.infer<typeof SessionEvent>;

/** A frame of the session stream. A draft has no seq; a client does not get it again after a reconnect. */
export type StreamFrame =
  | { kind: "event"; event: SessionEvent }
  | { kind: "draft"; promptId: string | null; itemId: string; itemKind: "assistant_message" | "reasoning"; text: string }
  | { kind: "status"; status: SessionStatus; attention: Attention; statusVersion: number };

// ---------------------------------------------------------------- the bridge (section 7)

export const BridgeUp = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"), harness: z.string(), harnessVersion: z.string().optional(), process: z.number().int().positive().optional(),
    capabilities: z.array(z.string()), native: NativeHandle.optional(), resumeFromBridgeSeq: z.number().int().nonnegative(),
    /** 0.9.6, optional: the repositories in the workspace folders of the sandbox, as keys. The control plane uses them only if the session has none. */
    repos: z.array(z.string().max(300)).max(20).optional(),
    /** Optional: the release of a bridge from the control plane (docs/sandbox-updates-and-names.md). Not there: the bridge of the image. */
    bridgeVersion: z.string().max(40).optional(),
    /** Optional: the image recipe of the sandbox. */
    image: z.string().max(40).optional(),
    /** E8a, optional: what this bridge can do beyond the commands of its contract, for example `park`. An older bridge has none. */
    features: z.array(z.string().max(40)).max(20).optional(),
  }),
  /**
   * The repositories in the workspace folders again, at the end of a turn when the list changed (display only, as in
   * `hello`). The bridge sends it only to a control plane whose `welcome` has `repos: true`.
   */
  z.object({ type: z.literal("repos"), repos: z.array(z.string().max(300)).max(20) }),
  z.object({ type: z.literal("boot"), phase: z.string(), status: z.string() }),
  z.object({ type: z.literal("heartbeat") }),
  z.object({ type: z.literal("event"), bridgeSeq: z.number().int().positive(), promptId: z.string().optional(), event: AdapterEvent }),
  z.object({ type: z.literal("draft"), promptId: z.string().optional(), itemId: z.string(), kind: z.enum(["assistant", "reasoning"]).default("assistant"), text: z.string() }),
  z.object({ type: z.literal("command.result"), commandId: z.string(), ok: z.boolean(), error: z.string().optional() }),
]);
export type BridgeUp = z.infer<typeof BridgeUp>;
export const BridgeUpBatch = z.object({ messages: z.array(BridgeUp).min(1).max(500) });

export type BridgeDown =
  /** `repos`: the control plane accepts the `repos` message (an older one refuses an unknown message). */
  | { type: "welcome"; ackedBridgeSeq: number; repos?: boolean }
  | { type: "ack"; bridgeSeq: number }
  | { type: "superseded" }
  | { type: "prompt.start"; commandId: string; promptId: string; content: string; author: string }
  | { type: "prompt.steer"; commandId: string; promptId: string; content: string }
  | { type: "turn.interrupt"; commandId: string }
  | { type: "request.resolve"; commandId: string; requestId: string; resolution: RequestDecision }
  | { type: "configure"; commandId: string; model?: string; mode?: string; thinking?: string; approvalMode?: ApprovalMode }
  | { type: "checkpoint"; commandId: string }
  | { type: "shutdown"; commandId: string; reason: string }
  /**
   * E8a (docs/elicitation.md, section 3.5): take a checkpoint although the tool calls of these requests run, then stop
   * the harness with `turn.parked`. Only to a bridge with the feature `park`.
   */
  | { type: "park"; commandId: string; requestIds: string[] }
  /**
   * E8a: the continuation of a parked prompt: run `content` as a prompt with this prompt ID (the bridge knows the ID),
   * one time for each command ID.
   */
  | { type: "prompt.resume"; commandId: string; promptId: string; content: string };

// ---------------------------------------------------------------- checkpoints (docs/session-state.md, section 3)

/** A path relative to the workspace folder or to the home folder: safe segments only, no "..". */
const RelPath = z.string().min(1).max(1024).refine(
  (path) => !path.startsWith("/") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.includes("\0")),
  "the path must be relative, with no empty, \".\" or \"..\" segment",
);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const GitSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

/** The Git state of one repository in a checkpoint (PR B). The bundle and the index are objects. */
export const CheckpointRepo = z.object({
  /** The folder of the repository, relative to the workspace folder. "." is the workspace folder. */
  path: z.union([z.literal("."), RelPath]),
  /** The commit of HEAD. Null: no commit yet. */
  head: GitSha.nullable(),
  /** The branch of HEAD (`refs/heads/...`). Null: a detached HEAD. */
  ref: z.string().max(400).nullable(),
  /** The work-in-progress commit: the tree of the working tree, with HEAD as the parent. Never a ref. */
  wip: GitSha,
  /** The object of the Git bundle: the branches, the tags, and the WIP commit, without the remote-tracking history. */
  bundle: Sha256,
  bundleSize: z.number().int().nonnegative(),
  /**
   * The commit of the staged state: the tree of `.git/index`, with HEAD as the parent. The bundle has it as
   * `refs/sand/staged`, thus a restore has the objects that the index names. Null: no index, or conflict stages.
   */
  staged: GitSha.nullable().default(null),
  /** The object of `.git/index`: the staged changes and the conflict stages. Null: no index. */
  index: Sha256.nullable(),
  indexSize: z.number().int().nonnegative(),
  /** The remotes, without credentials in the URL. */
  remotes: z.array(z.object({ name: z.string().max(200), url: z.string().max(2000) })).max(50),
  /** The remote-tracking refs: the bundle needs these commits from the remote. */
  tracking: z.array(z.object({ ref: z.string().max(400), sha: GitSha })).max(5000),
});
export type CheckpointRepo = z.infer<typeof CheckpointRepo>;

/** A file outside Git that the checkpoint keeps (section 4). A secret file is sealed: its key is `sealed/<hash>`. */
export const CheckpointFile = z.object({
  /** Relative to the workspace folder. */
  path: RelPath,
  /** The SHA-256 of the content (before the seal). */
  hash: Sha256,
  size: z.number().int().nonnegative(),
  /** The permission bits, for example 0o644. */
  mode: z.number().int().min(0).max(0o7777),
  secret: z.boolean(),
});
export type CheckpointFile = z.infer<typeof CheckpointFile>;

export const CheckpointExcludedReason = z.enum(["too_large", "total_limit", "secret_too_large", "no_seal_key", "unreadable"]);
export type CheckpointExcludedReason = z.infer<typeof CheckpointExcludedReason>;

export const CheckpointManifest = z.object({
  version: z.literal(1),
  /** The time of the snapshot in the sandbox. */
  at: z.string().max(40),
  /** The last Sand event (`bridgeSeq`) that the native state includes. */
  bridgeSeq: z.number().int().nonnegative(),
  /** The native files: relative to the home folder; a `.jsonl` file by its size, another file by its object. */
  native: z.array(z.object({
    path: RelPath, size: z.number().int().nonnegative(), hash: Sha256.optional(),
    /** The path of the file relative to the home folder, when it is not `path` (after a restore, see section 5). */
    local: RelPath.optional(),
  })).max(10_000),
  repos: z.array(CheckpointRepo).max(50),
  files: z.array(CheckpointFile).max(50_000),
  /** The files that the checkpoint does not keep, with the reason. The restore note lists them. */
  excluded: z.array(z.object({ path: RelPath, size: z.number().int().nonnegative(), reason: CheckpointExcludedReason })).max(10_000),
  /** The number of excluded files after the first 10,000. */
  excludedMore: z.number().int().nonnegative().default(0),
  /** The rebuildable folders that the checkpoint skips (caches and build output). */
  rebuildable: z.array(RelPath).max(10_000),
  harnessVersion: z.string().max(200).nullable().default(null),
  /** The image recipe of the sandbox (`/etc/sand-image`). A restore into a different recipe gets a note. */
  image: z.string().max(100).nullable().default(null),
});
export type CheckpointManifest = z.infer<typeof CheckpointManifest>;

/** A tool call that the restored agent does not remember: it ran, or ran on, after the checkpoint. */
export const RestoreTool = z.object({ itemId: z.string(), name: z.string(), status: z.string() });
export type RestoreTool = z.infer<typeof RestoreTool>;

/**
 * `GET /bridge/v1/sessions/{id}/restore` (docs/session-state.md, section 5): what a new bridge restores. A bridge
 * with a new spool asks for it before the harness starts. `checkpoint` null: there is nothing to restore.
 */
export const RestorePlan = z.object({
  checkpoint: z.object({ id: z.string(), at: z.string(), sandboxId: z.string().nullable(), manifest: CheckpointManifest }).nullable(),
  /** The native session of the harness (the last `native.changed`). */
  native: NativeHandle.nullable(),
  /** The tool calls after the checkpoint, the last 50. */
  toolsAfter: z.array(RestoreTool),
  /** The number of transcript items after the checkpoint. */
  itemsAfter: z.number().int().nonnegative(),
  /**
   * The harness process number of the last bridge. The new bridge counts after it, thus the control plane sees a new
   * process and interrupts a prompt that was in progress (it does not send the prompt again).
   */
  process: z.number().int().nonnegative().nullable().default(null),
});
export type RestorePlan = z.infer<typeof RestorePlan>;

/** A stored checkpoint, as the owner sees it. */
export const CheckpointSummary = z.object({
  id: z.string(),
  at: z.string(),
  bridgeSeq: z.number().int(),
  sandboxId: z.string().nullable(),
  repos: z.number().int(),
  files: z.number().int(),
  excluded: z.number().int(),
});
export type CheckpointSummary = z.infer<typeof CheckpointSummary>;

// ---------------------------------------------------------------- the REST bodies (section 9)

const ClientRequestId = z.string().min(8).max(128);

export const CreateSessionBody = z.object({
  title: z.string().max(200).optional(),
  project: z.string().optional(),
  harness: z.string().min(1),
  backend: z.string().min(1),
  mode: SessionMode.default("chat"),
  approvalMode: ApprovalMode.default("auto"),
  /**
   * The repositories of the session. With `sandbox: { new: {} }`, each item is a repository spec (RepoSpec of
   * src/contract/repo-spec.ts: `repo`, `ref`, `depth`, `filter`, `into`; `baseBranch` is an alias of `ref`), checked
   * strictly, and the control plane clones them. Else the keys are only recorded.
   */
  repos: z.array(z.looseObject({ repo: z.string(), baseBranch: z.string().optional() })).default([]),
  environment: z.string().optional(),
  prompt: z.string().optional(),
  /**
   * 0.9.3, optional: the model ("<provider>/<model>") for the session. The control plane sends it to the harness
   * before the first prompt, and the first prompt waits for the answer. No model: the default of `GET /v1/models`.
   */
  model: z.string().min(3).max(200).optional(),
  clientRequestId: ClientRequestId.optional(),
  /** The sandbox that runs the bridge of this session. It must be a sandbox of the caller, on the same backend. */
  sandboxId: z.string().min(1).max(200).optional(),
  /** With `sandboxId`: the control plane starts the bridge in the sandbox through sand-link. Preview. */
  startBridge: z.boolean().optional(),
  /**
   * Make a new cloud sandbox for the session (docs/ui-plan.md, phase 3d). Not with `sandboxId`. The answer comes
   * before the sandbox exists. The control plane makes the sandbox and starts the bridge, and the first prompt
   * starts when the bridge connects. The transcript shows the progress as `notice` items. Preview.
   */
  sandbox: z.object({
    new: z.object({
      /** A name for people. Many sandboxes can have one name (0.20.0); no name: a name from the prompt or the title. */
      name: z.string().optional(),
      /**
       * 0.20.0, "start fresh": the ID of a sandbox of the caller. The new sandbox gets its name (when `name` is not
       * there), its repositories (when `repos` is empty), its size, egress, labels, image and harness, with an empty
       * workspace. The old sandbox stays.
       */
      from: z.string().min(1).max(200).optional(),
      /** 0.20.0: opaque labels of the new sandbox (the rules of session labels). With `from`, they replace its labels. */
      labels: CallerLabels.optional(),
      /**
       * 0.24.0, deprecated since 0.25.0 (removed in a future release): the feed selection of the new sandbox
       * (docs/package-feeds.md, section 5.2). It changes only the public feeds: names of the catalog are added to the
       * public feeds with `default: true`, and `defaultFeeds: false` leaves out those defaults. A feed with a credential
       * needs no selection. With `from`, they replace its selection.
       */
      feeds: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)).max(50).optional(),
      defaultFeeds: z.boolean().optional(),
      /**
       * A computer of the local agent of the person (docs/host-agent.md, section 7): the agent makes a Docker sandbox
       * there. Needs `backend: "docker"`. It takes `name`, `labels`, `image`, `repos` and `instructions`; not `from`,
       * `feeds`, `mcp` or `policy`.
       */
      computer: z.string().regex(/^cmp_[0-9a-f]{20}$/).optional(),
      /**
       * Only with `computer`: an image of the list of the agent of that computer (`sand host enable --image`). No
       * image: the first image of the list (`sand-base:latest`). The agent refuses an image that is not in its list.
       */
      image: z.string().regex(/^[a-z0-9][a-z0-9._/:@-]{0,199}$/).optional(),
    }).strict(),
  }).optional(),
  /**
   * 0.19.1, optional, only with `sandbox: { new: {} }`: the sandbox layer of MCP servers of the new sandbox, the same
   * shape and rules as the `mcp` of `POST /v1/sandboxes` (docs/mcp.md, "A service"). No secrets; a gateway entry
   * names a known gateway.
   */
  mcp: z.object({ servers: z.record(z.string(), z.unknown()).optional(), repository: z.boolean().optional() }).strict().optional(),
  /**
   * 0.19.1, optional, only with `sandbox: { new: {} }`: extra instructions for the harness, at most 32 KiB (UTF-8).
   * The control plane writes them into `~/.omp/agent/AGENTS.md` and `~/.claude/CLAUDE.md` of the sandbox at each
   * prepare (create, start, new compute). docs/agent-host.md, section 11.
   */
  instructions: z.string().optional(),
  /** Opaque labels for the session (a key with the prefix `sand.` is refused). Sand stores and filters them only. */
  labels: CallerLabels.optional(),
  /**
   * S5, optional, only for a chat session: limits that the control plane enforces (docs/control-plane.md, "Session
   * deadline and turn limit"). `timeoutSeconds`: the session ends that many seconds after its create (the control
   * plane stores the absolute time). `maxTurns`: the most model requests of the agent. At a limit the control plane
   * interrupts the turn and ends the session (`ended.reason`: `deadline` or `turn_limit`). Each value is a whole number
   * from 1 to the maximum of the deployment (SAND_SESSION_MAX_TIMEOUT_SECONDS, SAND_SESSION_MAX_TURNS), else 400.
   */
  limits: z.object({
    timeoutSeconds: z.number().int().positive().optional(),
    maxTurns: z.number().int().positive().optional(),
  }).strict().optional(),
  /**
   * R-15, optional, only with `sandbox: { new: {} }`: the Git and pull-request policy of the new sandbox
   * (`SessionPolicy`; docs/git.md, "The policy of a session"). It only narrows the deployment and the identity or login.
   */
  policy: SessionPolicy.optional(),
  /**
   * Optional: the Switchboard profile of the session (`SWITCHBOARD_PROFILE_PATTERN`; docs/service-callers.md, "Relay").
   * The relay sends it as `x-sand-profile` on each call of the sandbox of the session; the sandbox cannot set or change
   * it. Fixed at the create: a PATCH cannot change it.
   */
  switchboardProfile: SwitchboardProfile.optional(),
  /**
   * E6, optional, only for a chat session: the question route (docs/elicitation.md, section 3.4). Not there: `parent`
   * for a service or an agent host, `human` for a person. A person's `parent` escalates after 30 minutes unless
   * `escalateAfterSeconds` says otherwise. `human` for an agent owner, and `off` with `approvalMode: "ask"`, are 400.
   */
  questions: QuestionsInput.optional(),
});
export const SetApprovalModeBody = z.object({ clientRequestId: ClientRequestId, approvalMode: ApprovalMode });
export const PostPromptBody = z.object({ clientRequestId: ClientRequestId, content: z.string().min(1).max(200_000), intent: PromptIntent.default("queue") });
export const CommandBody = z.object({ clientRequestId: ClientRequestId });
export const ResolveRequestBody = z.object({ clientRequestId: ClientRequestId, resolution: RequestDecision });
/** E6: give an open request of a `parent` session to the owner. The note is redacted and at most 1000 characters. */
export const EscalateRequestBody = z.object({ clientRequestId: ClientRequestId, note: z.string().max(MAX_ESCALATE_NOTE).optional() });
export const ConfigureBody = z.object({ clientRequestId: ClientRequestId, model: z.string().optional(), mode: z.string().optional(), thinking: z.string().optional() });
/** 0.9.3: queue a failed prompt again, optionally with a different model. Only the last prompt, and only one time. */
export const RetryPromptBody = z.object({ clientRequestId: ClientRequestId, model: z.string().min(3).max(200).optional() });
export const ReadBody = z.object({ seq: z.number().int().nonnegative() });
export const PatchSessionBody = z.object({
  title: z.string().max(200).optional(),
  archived: z.boolean().optional(),
  /**
   * Repositories that the owner adds to the session by hand, as keys or Git URLs (the control plane keeps only the
   * key). They become repositories of the owner (`repos`), after the ones that the session has.
   */
  repos: z.array(z.string().min(1).max(2000)).min(1).max(20).optional(),
  /**
   * S7: a new policy for the sandbox of the session, the whole policy. It can only narrow the policy that the sandbox
   * has (`policyWidening`): no repository added, no `git` from `read` to `push-branch`. A wider one is 403
   * `policy_widening`. docs/git.md, "The policy of a session".
   */
  policy: SessionPolicy.optional(),
  /** Fixed at the create: a PATCH with `switchboardProfile` is 400 (the session keeps its profile). */
  switchboardProfile: z.unknown().refine((value) => value === undefined, {
    message: "the Switchboard profile of a session is fixed at its create",
  }).optional(),
  /**
   * E6: change the question route or the escalate time. It applies at once to who may answer and to the timer of the
   * open requests; a change to or from `off` reaches the agent at the next start of the harness. A service may change
   * it only while the route is `parent`.
   */
  questions: QuestionsInput.optional(),
});

export const ImportBody = z.object({
  harness: z.string().min(1),
  nativeSessionId: z.string().min(1).max(200),
  /** The byte offset in the native file where this part starts. A part with a known offset changes nothing. */
  offset: z.number().int().nonnegative(),
  /** The byte offset where this part ends. The next part starts here. */
  end: z.number().int().nonnegative(),
  title: z.string().max(200).optional(),
  repo: z.string().optional(),
  cwd: z.string().optional(),
  events: z.array(AdapterEvent).max(5000),
});
export type ImportBody = z.infer<typeof ImportBody>;
