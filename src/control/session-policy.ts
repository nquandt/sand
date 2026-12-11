/**
 * R-15: the Git and pull-request policy of a session (docs/git.md, "The policy of a session"). The create call of a
 * session with a new sandbox can carry `policy: { git, branchPrefix, pullRequest }`. It only narrows: the deployment
 * (protected branches, the repository list) and the identity or the login still apply.
 *
 * Where it is enforced:
 * - The Git proxy (`gitRefusal`, `outsidePrefix`): `none` refuses clone, fetch and push; `read` refuses a push;
 *   `push-branch` refuses a ref update outside `refs/heads/<branchPrefix>`. S7: `repositories` refuses every other
 *   repository, after the repository list of the deployment and with no approval request (`proxyDecision`).
 * - The MCP calls through `/relay/<name>` (gateways and service relays, `mcpRefusal`): Sand has no pull-request path of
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

/** The tools of a pull request that change it, by the name without the gateway prefix (`<upstream>__`). */
const MERGE_TOOL = /(^|_)(merge|complete)_(pull_request|pr)(_|$)/;
const PR_WRITE_TOOL = /(^|_)(create|update)_(pull_request|pr)(_|$)|(^|_)ready_for_review(_|$)/;
const PR_CREATE_TOOL = /(^|_)create_(pull_request|pr)(_|$)/;
/** Tools that write repository content or branches through an API, around the Git proxy. */
const GIT_WRITE_TOOL = /(^|_)(push_files|create_or_update_file|delete_file|create_branch)$/;

/** The name of a tool without the prefix of a gateway (`github__create_pull_request` → `create_pull_request`). */
export function bareToolName(name: string): string {
  const at = name.lastIndexOf("__");
  return (at >= 0 ? name.slice(at + 2) : name).toLowerCase();
}

/** Why the policy refuses this tool call, or null. `args`: the arguments of the call. */
export function toolRefusal(policy: SessionPolicy, name: string, args: Record<string, unknown>): string | null {
  const tool = bareToolName(name);
  if (policy.pullRequest !== undefined) {
    if (MERGE_TOOL.test(tool)) return `sand: ${name} is refused: a session with a pull-request policy cannot merge or complete a pull request.`;
    if (PR_WRITE_TOOL.test(tool)) {
      if (policy.pullRequest === "none") return `sand: ${name} is refused: the policy of this session is pullRequest "none".`;
      if (policy.pullRequest === "draft") {
        const draft = args.draft ?? args.isDraft;
        if (PR_CREATE_TOOL.test(tool) && draft !== true) {
          return `sand: ${name} is refused: the policy of this session is pullRequest "draft". Call it again with "draft": true.`;
        }
        if (/ready_for_review/.test(tool) || draft === false) {
          return `sand: ${name} is refused: the policy of this session is pullRequest "draft"; a pull request stays a draft.`;
        }
      }
    }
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

/** A JSON-RPC message of MCP. */
interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown };
}

/**
 * The refusal of an MCP request body for the policy: the answer to send instead of the call, the tools and the
 * reasons. Null: no `tools/call` in the body is refused (or the body is not JSON: it is not an MCP call, and the
 * service decides). A batch with one refused call is refused as a whole; each call gets an answer.
 */
export function mcpRefusal(policy: SessionPolicy, body: ArrayBuffer | Uint8Array): { answer: unknown; refused: { tool: string; reason: string }[] } | null {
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
    const reason = toolRefusal(policy, name, args);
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
