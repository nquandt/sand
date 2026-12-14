/**
 * R-15: the Git and pull-request policy of a session (docs/git.md, "The policy of a session"). The create call of a
 * session with a new sandbox can carry `policy: { git, branchPrefix, pullRequest }`. It only narrows: the deployment
 * (protected branches, the repository list) and the identity or the login still apply.
 *
 * Where it is enforced:
 * - The Git proxy (`gitRefusal`, `outsidePrefix`): `none` refuses clone, fetch and push; `read` refuses a push;
 *   `push-branch` refuses a ref update outside `refs/heads/<branchPrefix>`. S7: `repositories` refuses every other
 *   repository, after the repository list of the deployment and with no approval request (`proxyDecision`).
 * - The MCP calls through `/relay/<name>` (gateways and service relays, `mcpRefusal`, `pullRequestTool`): Sand has no pull-request path of
 *   its own, so it refuses the `tools/call` of the pull-request and content-write tools of the GitHub and Azure DevOps
 *   MCP servers that the policy does not allow. The relay also sends the policy as `x-sand-policy`, so that a gateway
 *   (Switchboard) can apply its own rules.
 */
import type { SessionPolicy } from "../contract/session.ts";
import type { RefUpdate } from "./git.ts";

/** The line that ends each refusal: the agent must not go around it. */
const GO_AROUND = "sand: Do not try another way. Tell the user, and do other work.";

/** A refusal of the Git proxy for the session policy: the `remote: sand:` lines. Null: the policy allows the request. */
export function gitRefusal(policy: SessionPolicy, write: boolean): { lines: string[] } | null {
  if (policy.git === "none") {
    return { lines: ["sand: This sandbox has no Git access: the policy of its session is git \"none\".", GO_AROUND] };
  }
  if (policy.git === "read" && write) {
    return { lines: ["sand: This sandbox can clone and fetch, but not push: the policy of its session is git \"read\".", GO_AROUND] };
  }
  return null;
}

/** The ref updates of a push that are not branches under the prefix (`refs/heads/<prefix>...`): tags, other branches. */
export function outsidePrefix(updates: RefUpdate[], prefix: string): RefUpdate[] {
  const head = `refs/heads/${prefix}`;
  return updates.filter((update) => !update.ref.startsWith(head) || update.ref.length === head.length);
}

/** The message of a push refused for the prefix. */
export function prefixMessage(refused: RefUpdate[], prefix: string): string {
  const refs = refused.map((update) => update.ref.replace(/^refs\/heads\//, "")).join(", ");
  return `${refs}: this sandbox pushes only branches under "${prefix}" (the policy of its session is git "push-branch"). Push a branch such as ${prefix}<name>.`;
}

/**
 * What a pull-request tool does: `read` and `review` (comments, reviews, reviewers, votes) do not change the pull
 * request; `create`, `update` and `ready` do; `merge` merges or completes it (also auto-complete); `delegate` has
 * another agent (Copilot) open one, so Sand cannot see or force its draft flag; `write` is a tool whose name says pull
 * request that Sand does not know: it fails closed.
 */
export type PullRequestToolKind = "read" | "review" | "create" | "update" | "ready" | "merge" | "delegate" | "write";

/** A pull-request tool call. `draftKey`: the argument that the tool reads for the draft flag (create and update only). */
export interface PullRequestTool {
  kind: PullRequestToolKind;
  draftKey?: "draft" | "isDraft";
}

/** The `action` of the Azure DevOps `repo_pull_request_write` (`@azure-devops/mcp` 2.11.1 and the remote server). */
function adoPullRequestWrite(args: Record<string, unknown>): PullRequestTool {
  switch (args.action) {
    case "create":
      return { kind: "create", draftKey: "isDraft" };
    case "update":
      return args.autoComplete === true ? { kind: "merge" } : { kind: "update", draftKey: "isDraft" };
    case "update_reviewers":
    case "vote":
      return { kind: "review" };
    default:
      return { kind: "write" };
  }
}

/** The older Azure DevOps update tool: auto-complete is a completion. */
function adoUpdatePullRequest(args: Record<string, unknown>): PullRequestTool {
  return args.autoComplete === true ? { kind: "merge" } : { kind: "update", draftKey: "isDraft" };
}

/**
 * The known pull-request tools, by the name without the gateway prefix. Checked against the tool lists of
 * github/github-mcp-server (README, v2.3.0) and `@azure-devops/mcp` 2.11.1 (dist/tools/repositories.js), and the
 * Switchboard presets (github, azure-devops, azure-devops-local).
 */
const KNOWN_PULL_REQUEST_TOOLS: Record<string, PullRequestTool | ((args: Record<string, unknown>) => PullRequestTool)> = {
  // GitHub remote MCP server.
  create_pull_request: { kind: "create", draftKey: "draft" },
  update_pull_request: { kind: "update", draftKey: "draft" },
  update_pull_request_branch: { kind: "update" },
  merge_pull_request: { kind: "merge" },
  pull_request_read: { kind: "read" },
  list_pull_requests: { kind: "read" },
  search_pull_requests: { kind: "read" },
  pull_request_review_write: { kind: "review" },
  add_comment_to_pending_review: { kind: "review" },
  add_reply_to_pull_request_comment: { kind: "review" },
  request_copilot_review: { kind: "review" },
  create_pull_request_with_copilot: { kind: "delegate" },
  assign_copilot_to_issue: { kind: "delegate" },
  assign_copilot_to_issue_with_intent: { kind: "delegate" },
  // Azure DevOps MCP server (the sidecar and the remote server).
  repo_pull_request: { kind: "read" },
  repo_pull_request_org: { kind: "read" },
  repo_pull_request_thread: { kind: "read" },
  repo_pull_request_thread_write: { kind: "review" },
  repo_pull_request_write: adoPullRequestWrite,
  // Older Azure DevOps MCP names.
  repo_create_pull_request: { kind: "create", draftKey: "isDraft" },
  repo_update_pull_request: adoUpdatePullRequest,
};

/** A name that says pull request: `pull_request`, `pullrequest`, `pr`, `prs`, or `ready_for_review`. */
const PULL_REQUEST_NAME = /(^|_)(pull_?requests?|prs?)(_|$)|(^|_)ready_for_review(_|$)/;
const MERGE_WORD = /(^|_)(merge|complete|auto_?complete)(_|$)/;
const READ_NAME = /^(get|list|search|read)_|_(get|list|read)$/;

/**
 * The pull-request tool of a call, or null when the tool is not a pull-request tool. The one list for the policy
 * (`toolRefusal`) and for the record of the pull requests of a session. An unknown name that says pull request is
 * `write` unless its name is a merge, create, update or read name.
 */
export function pullRequestTool(name: string, args: Record<string, unknown>): PullRequestTool | null {
  const tool = bareToolName(name);
  const known = Object.hasOwn(KNOWN_PULL_REQUEST_TOOLS, tool) ? KNOWN_PULL_REQUEST_TOOLS[tool] : undefined;
  if (known) return typeof known === "function" ? known(args) : known;
  if (!PULL_REQUEST_NAME.test(tool)) return null;
  if (MERGE_WORD.test(tool)) return { kind: "merge" };
  if (/(^|_)ready_for_review(_|$)/.test(tool)) return { kind: "ready" };
  if (/(^|_)create(_|$)/.test(tool)) return { kind: "create" };
  if (/(^|_)update(_|$)/.test(tool)) return { kind: "update" };
  if (READ_NAME.test(tool)) return { kind: "read" };
  return { kind: "write" };
}

/** The draft flag of a call: the key of the tool, or for an unknown tool `draft` or `isDraft` (false wins). */
function draftFlag(pr: PullRequestTool, args: Record<string, unknown>): boolean | undefined {
  if (pr.draftKey) return typeof args[pr.draftKey] === "boolean" ? (args[pr.draftKey] as boolean) : undefined;
  if (args.draft === false || args.isDraft === false) return false;
  if (args.draft === true || args.isDraft === true) return true;
  return undefined;
}

/** Tools that write repository content or branches through an API, around the Git proxy. */
const GIT_WRITE_TOOL = /(^|_)(push_files|create_or_update_file|delete_file|create_branch|file_write)$/;

/** The name of a tool without the prefix of a gateway (`github__create_pull_request` → `create_pull_request`). */
export function bareToolName(name: string): string {
  const at = name.lastIndexOf("__");
  return (at >= 0 ? name.slice(at + 2) : name).toLowerCase();
}

/** Why the pull-request policy refuses this call, or null. */
function pullRequestRefusal(policy: SessionPolicy["pullRequest"], name: string, pr: PullRequestTool, args: Record<string, unknown>): string | null {
  if (pr.kind === "read" || pr.kind === "review") return null;
  if (pr.kind === "merge") return `sand: ${name} is refused: a session with a pull-request policy cannot merge or complete a pull request.`;
  if (policy === "open") return null;
  if (policy === "none") return `sand: ${name} is refused: the policy of this session is pullRequest "none".`;
  // draft
  if (pr.kind === "delegate" || pr.kind === "write") {
    return `sand: ${name} is refused: the policy of this session is pullRequest "draft", and Sand cannot keep a pull request of this tool a draft.`;
  }
  const draft = draftFlag(pr, args);
  if (pr.kind === "create" && draft !== true) {
    return `sand: ${name} is refused: the policy of this session is pullRequest "draft". Call it again with "${pr.draftKey ?? "draft"}": true.`;
  }
  if (pr.kind === "ready" || draft === false) {
    return `sand: ${name} is refused: the policy of this session is pullRequest "draft"; a pull request stays a draft.`;
  }
  return null;
}

/** The meta-tool of an MCP gateway that calls a different tool: `call_tool({ name, arguments })`. */
const CALL_TOOL = "call_tool";

/**
 * The tool that a `tools/call` really calls. An MCP gateway can give a meta-tool `call_tool(name, arguments)` that
 * calls any tool by its name; the policy and the record of the pull requests must see that tool, not the meta-tool.
 * Null: a `call_tool` that names no tool, names `call_tool` again, or has arguments that are not an object. The
 * gateway refuses such a call; the policy refuses it also (it cannot know the tool).
 */
export function effectiveCall(name: string, args: Record<string, unknown>): { name: string; args: Record<string, unknown> } | null {
  if (bareToolName(name) !== CALL_TOOL) return { name, args };
  const inner = args.name;
  if (typeof inner !== "string" || bareToolName(inner) === CALL_TOOL) return null;
  const innerArgs = args.arguments;
  if (innerArgs === undefined) return { name: inner, args: {} };
  if (!innerArgs || typeof innerArgs !== "object" || Array.isArray(innerArgs)) return null;
  return { name: inner, args: innerArgs as Record<string, unknown> };
}

/**
 * Why the policy refuses this tool call, or null. `args`: the arguments of the call. A call through the meta-tool
 * `call_tool` is the call of the tool that it names (`effectiveCall`).
 */
export function toolRefusal(policy: SessionPolicy, calledName: string, calledArgs: Record<string, unknown>): string | null {
  if (policy.pullRequest === undefined && policy.git === undefined) return null;
  const call = effectiveCall(calledName, calledArgs);
  if (!call) return `sand: ${calledName} is refused: this session has a policy, and the call does not name one tool with an object of arguments.`;
  const { name, args } = call;
  const tool = bareToolName(name);
  if (policy.pullRequest !== undefined) {
    const pr = pullRequestTool(name, args);
    const reason = pr ? pullRequestRefusal(policy.pullRequest, name, pr, args) : null;
    if (reason) return reason;
  }
  if (policy.git !== undefined && GIT_WRITE_TOOL.test(tool)) {
    if (policy.git !== "push-branch") return `sand: ${name} is refused: the policy of this session is git "${policy.git}".`;
    const branch = args.branch ?? args.branchName;
    const prefix = policy.branchPrefix ?? "";
    if (typeof branch !== "string" || !branch.replace(/^refs\/heads\//, "").startsWith(prefix) || branch.replace(/^refs\/heads\//, "") === prefix) {
      return `sand: ${name} is refused: this session writes only to branches under "${prefix}" (git "push-branch").`;
    }
  }
  return null;
}

/** Does a gateway tool name match a stored tool pattern (`*` matches any text). */
function toolPatternMatches(pattern: string, name: string): boolean {
  let patternIndex = 0;
  let nameIndex = 0;
  let starIndex = -1;
  let retryIndex = 0;
  while (nameIndex < name.length) {
    if (patternIndex < pattern.length && pattern[patternIndex] !== "*" && pattern[patternIndex] === name[nameIndex]) {
      patternIndex++;
      nameIndex++;
    } else if (pattern[patternIndex] === "*") {
      starIndex = patternIndex++;
      retryIndex = nameIndex;
    } else if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      nameIndex = ++retryIndex;
    } else {
      return false;
    }
  }
  while (pattern[patternIndex] === "*") patternIndex++;
  return patternIndex === pattern.length;
}

/** Why the stored MCP tool patterns refuse this call, or null. `tool_search` remains available to discover tools. */
function mcpToolPatternRefusal(calledName: string, calledArgs: Record<string, unknown>, patterns: readonly string[]): string | null {
  const call = effectiveCall(calledName, calledArgs);
  if (!call) return `sand: ${calledName} is refused: this session enforces MCP tool patterns, but the call does not name one tool.`;
  if (bareToolName(call.name) === "tool_search") return null;
  if (patterns.some((pattern) => toolPatternMatches(pattern, call.name))) return null;
  return `sand: ${call.name} is refused: it does not match any "tools" pattern allowed by this session's MCP entry.`;
}

/** A JSON-RPC message of MCP. */
interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown };
}

/**
 * Refuse a request body when the session policy or stored gateway tool patterns reject a `tools/call`. The answer is a
 * JSON-RPC tool error; null means that no call is refused (or the body is not JSON, which the service decides).
 */
export function mcpRefusal(
  policy: SessionPolicy | null,
  body: ArrayBuffer | Uint8Array,
  /** Undefined: no MCP-tool enforcement. An empty list refuses every tool except `tool_search`. */
  allowedTools?: readonly string[],
): { answer: unknown; refused: { tool: string; reason: string }[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return null;
  }
  const messages = (Array.isArray(parsed) ? parsed : [parsed]) as RpcMessage[];
  const refused: { tool: string; reason: string }[] = [];
  const reasons = messages.map((message) => {
    if (!message || typeof message !== "object" || message.method !== "tools/call") return null;
    const name = message.params?.name;
    if (typeof name !== "string") return null;
    const args = message.params?.arguments && typeof message.params.arguments === "object" ? (message.params.arguments as Record<string, unknown>) : {};
    const reason = (policy ? toolRefusal(policy, name, args) : null) ?? (allowedTools === undefined ? null : mcpToolPatternRefusal(name, args, allowedTools));
    if (reason) refused.push({ tool: name, reason });
    return reason;
  });
  if (refused.length === 0) return null;
  const answers = messages
    .map((message, index) => ({ message, reason: reasons[index] ?? "sand: another call of this batch was refused; send it alone." }))
    .filter(({ message }) => message && typeof message === "object" && message.id !== undefined && message.id !== null)
    .map(({ message, reason }) => ({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: `${reason}\n${GO_AROUND}` }], isError: true },
    }));
  return { answer: Array.isArray(parsed) ? answers : (answers[0] ?? null), refused };
}
