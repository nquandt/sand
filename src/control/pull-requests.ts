/**
 * The pull requests of a session (docs/git.md, "The pull requests of a session"). Sand has no pull-request API of its
 * own: an agent opens a pull request with an MCP tool of a gateway or a service relay (`/relay/<name>`). The relay
 * sends the call, and the answer comes back through the control plane. Here the control plane reads that answer:
 *
 * - `pullRequestCalls`: the `tools/call` messages of the request body that create or update a pull request. The list
 *   of these tools is the one of the policy (`pullRequestTool` in session-policy.ts): for example
 *   `create_pull_request`, `update_pull_request`, and `repo_pull_request_write` with `action` `create` or `update`.
 * - `observeAnswer`: a copy of the answer stream (JSON or `text/event-stream`) that finds the JSON-RPC result of each of
 *   those calls, as it passes to the sandbox. The answer goes to the sandbox unchanged.
 * - `pullRequestOfResult`: the pull request in a result that is not an error: the URL and the number come from the
 *   answer of the Git host (GitHub `html_url` or `url`, Azure DevOps `pullRequestId` and the repository); never from the
 *   text of the agent. `head`, `base` and `draft` come from the answer; for GitHub, when the answer does not give them
 *   (a short answer `{ id, url }`), from the arguments of the same call, which the host accepted, and only when those
 *   arguments name the same repository.
 */
import { repoKey } from "@sand/repo-key";
import { effectiveCall, pullRequestTool } from "./session-policy.ts";

/** A create or an update of a pull request in a request body. */
export interface PullRequestCall {
  tool: string;
  kind: "create" | "update";
  args: Record<string, unknown>;
}

/** A pull request that the answer of the Git host names. */
export interface ObservedPullRequest {
  host: string;
  repository: string;
  number: number;
  url: string;
  head: string | null;
  base: string | null;
  draft: boolean | null;
}

/** The most bytes of an answer that the control plane reads for pull requests. The rest passes unread. */
export const OBSERVE_LIMIT = 4 * 1024 * 1024;

const MAX_TEXT = 255;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The key of a JSON-RPC id (a number and a text of the same digits are different ids). */
const idKey = (id: unknown): string | null => (typeof id === "string" || typeof id === "number" ? JSON.stringify(id) : null);

/**
 * The `tools/call` messages of a request body that create or update a pull request, by the key of their id. A
 * notification (no id) has no answer, thus it is not in the map. A body that is not JSON: an empty map.
 */
export function pullRequestCalls(body: ArrayBuffer | Uint8Array | undefined): Map<string, PullRequestCall> {
  const calls = new Map<string, PullRequestCall>();
  if (!body || body.byteLength === 0) return calls;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return calls;
  }
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!isObject(message) || message.method !== "tools/call" || !isObject(message.params)) continue;
    const key = idKey(message.id);
    const name = message.params.name;
    if (key === null || typeof name !== "string") continue;
    // A call through the meta-tool `call_tool` of a gateway is the call of the tool that it names.
    const call = effectiveCall(name, isObject(message.params.arguments) ? message.params.arguments : {});
    if (!call) continue;
    const kind = pullRequestTool(call.name, call.args)?.kind;
    if (kind !== "create" && kind !== "update") continue;
    calls.set(key, { tool: call.name, kind, args: call.args });
  }
  return calls;
}

/** A branch name: no `refs/heads/`, at most 255 characters, no control character. Else null. */
function branch(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/^refs\/heads\//, "");
  return name && name.length <= MAX_TEXT && !/[\u0000-\u001f\u007f]/.test(name) ? name : null;
}

const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

/** The object of an MCP tool result that is not an error: `structuredContent`, else the first text that is a JSON object. */
export function resultObject(result: unknown): Record<string, unknown> | null {
  if (!isObject(result) || result.isError === true) return null;
  if (isObject(result.structuredContent)) return result.structuredContent;
  if (!Array.isArray(result.content)) return null;
  for (const part of result.content) {
    if (!isObject(part) || part.type !== "text" || typeof part.text !== "string") continue;
    try {
      const value: unknown = JSON.parse(part.text);
      if (isObject(value)) return value;
    } catch {
      // Not JSON: the next part.
    }
  }
  return null;
}

/** A web or REST address of a GitHub pull request: the host, the owner, the name and the number. */
function githubAddress(value: unknown): { host: string; owner: string; name: string; number: number } | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  const web = /^https:\/\/([a-z0-9.-]+)\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d{1,10})\/?$/i.exec(value);
  if (web) return { host: web[1]!.toLowerCase(), owner: web[2]!, name: web[3]!, number: Number(web[4]) };
  // The REST address: api.github.com (github.com), or <host>/api/v3 (GitHub Enterprise Server).
  const api = /^https:\/\/([a-z0-9.-]+)(\/api\/v3)?\/repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pulls\/(\d{1,10})\/?$/i.exec(value);
  if (!api) return null;
  const apiHost = api[1]!.toLowerCase();
  if (!api[2] && apiHost !== "api.github.com") return null;
  return { host: apiHost === "api.github.com" ? "github.com" : apiHost, owner: api[3]!, name: api[4]!, number: Number(api[5]) };
}

function githubPullRequest(answer: Record<string, unknown>, args: Record<string, unknown>): ObservedPullRequest | null {
  const links = isObject(answer._links) && isObject(answer._links.html) ? answer._links.html.href : undefined;
  const address = [answer.html_url, links, answer.url].map(githubAddress).find((item) => item !== null);
  if (!address || address.number < 1) return null;
  if (answer.number !== undefined && answer.number !== address.number) return null;
  const repository = repoKey(`https://${address.host}/${address.owner}/${address.name}`);
  if (!repository) return null;
  // The arguments count only when they name the same repository (the GitHub MCP server: `owner` and `repo`).
  const same = typeof args.owner === "string" && typeof args.repo === "string"
    && args.owner.toLowerCase() === address.owner.toLowerCase() && args.repo.toLowerCase() === address.name.toLowerCase();
  const head = isObject(answer.head) ? branch(answer.head.ref) : same ? branch(args.head) : null;
  const base = isObject(answer.base) ? branch(answer.base.ref) : same ? branch(args.base) : null;
  const draft = flag(answer.draft) ?? (same ? flag(args.draft) : null);
  const url = `https://${address.host}/${address.owner}/${address.name}/pull/${address.number}`;
  return { host: address.host, repository, number: address.number, url, head, base, draft };
}

/** The organization of an Azure DevOps address (`dev.azure.com/<org>/...` or `<org>.visualstudio.com/...`). */
function azureOrganization(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host === "dev.azure.com") return decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] ?? "") || null;
  if (host.endsWith(".visualstudio.com") && host !== "vs-ssh.visualstudio.com") return host.slice(0, -".visualstudio.com".length);
  return null;
}

/** The key of an Azure DevOps repository: `dev.azure.com/<org>/<project>/<repo>`. */
const azureKey = (organization: string, project: string, name: string): string | null =>
  repoKey(`https://dev.azure.com/${[organization, project, "_git", name].map(encodeURIComponent).join("/")}`);

function azurePullRequest(answer: Record<string, unknown>, candidates: readonly string[]): ObservedPullRequest | null {
  const number = answer.pullRequestId;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) return null;
  const repo = answer.repository;
  const name = typeof repo === "string" ? repo : isObject(repo) && typeof repo.name === "string" ? repo.name : null;
  // The short answer of `@azure-devops/mcp` 2.11.1 has the names at the top: `repository` and `project`.
  const project = isObject(repo) && isObject(repo.project) && typeof repo.project.name === "string"
    ? repo.project.name
    : typeof answer.project === "string" ? answer.project : null;
  let repository: string | null = null;
  // The full answer: the web address of the repository, or the organization of a REST address and the names.
  if (isObject(repo) && typeof repo.webUrl === "string") repository = repoKey(repo.webUrl);
  if (!repository && name && project) {
    const organization = azureOrganization(isObject(repo) ? repo.url : undefined) ?? azureOrganization(answer.url);
    if (organization) repository = azureKey(organization, project, name);
  }
  // A short answer (the name of the repository only): the one repository of the session with that name (and project).
  if (!repository && name) {
    const found = candidates.filter((key) => {
      const parts = key.split("/");
      return parts.length === 4 && parts[0] === "dev.azure.com" && parts[3]!.toLowerCase() === name.toLowerCase()
        && (!project || parts[2]!.toLowerCase() === project.toLowerCase());
    });
    if (found.length === 1) repository = found[0]!;
  }
  if (!repository || !repository.startsWith("dev.azure.com/")) return null;
  const [, organization, projectName, repoName] = repository.split("/") as [string, string, string, string];
  const url = `https://dev.azure.com/${[organization, projectName, "_git", repoName].map(encodeURIComponent).join("/")}/pullrequest/${number}`;
  return { host: "dev.azure.com", repository, number, url, head: branch(answer.sourceRefName), base: branch(answer.targetRefName), draft: flag(answer.isDraft) };
}

/**
 * The pull request in the result of a create or an update, or null (an error, no pull request, an answer that does not
 * name its repository). `candidates`: the repository keys of the session (its policy, `repos` and `usedRepos`); only an
 * Azure DevOps answer that names the repository with no organization uses them.
 */
export function pullRequestOfResult(call: PullRequestCall, result: unknown, candidates: readonly string[] = []): ObservedPullRequest | null {
  const answer = resultObject(result);
  if (!answer) return null;
  return answer.pullRequestId !== undefined ? azurePullRequest(answer, candidates) : githubPullRequest(answer, call.args);
}

/**
 * The answer stream with a reader of its JSON-RPC results: each result of a call of `calls` goes to `seen`, in the
 * order of the stream. The bytes pass unchanged. `seen` runs before the next chunk passes, and the stream ends only
 * after the last `seen`: a sandbox that read the whole answer finds the pull request recorded. A `seen` that throws
 * only logs. After `OBSERVE_LIMIT` bytes, or when each call has its result, the rest is not read.
 */
export function observeAnswer(
  body: ReadableStream<Uint8Array>,
  contentType: string | null,
  calls: ReadonlyMap<string, PullRequestCall>,
  seen: (call: PullRequestCall, result: unknown) => Promise<void>,
): ReadableStream<Uint8Array> {
  const open = new Map(calls);
  const sse = /^\s*text\/event-stream/i.test(contentType ?? "");
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  let done = open.size === 0;

  const message = async (value: unknown) => {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (!isObject(item) || !("result" in item)) continue;
      const key = idKey(item.id);
      const call = key === null ? undefined : open.get(key);
      if (!call) continue;
      open.delete(key!);
      try {
        await seen(call, item.result);
      } catch (error) {
        console.error("sand: the pull request of a relayed answer was not recorded:", error instanceof Error ? error.message : String(error));
      }
    }
    if (open.size === 0) done = true;
  };
  const parse = async (data: string) => {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    await message(value);
  };
  // One event of the stream: its `data:` lines, joined.
  const event = (block: string) => {
    const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    return data ? parse(data) : Promise.resolve();
  };
  const events = async (final: boolean) => {
    text = text.replace(/\r\n/g, "\n");
    for (let at = text.indexOf("\n\n"); at >= 0 && !done; at = text.indexOf("\n\n")) {
      const block = text.slice(0, at);
      text = text.slice(at + 2);
      await event(block);
    }
    if (final && !done && text.trim()) await event(text);
  };

  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      controller.enqueue(chunk);
      if (done) return;
      size += chunk.byteLength;
      if (size > OBSERVE_LIMIT) {
        done = true;
        text = "";
        return;
      }
      text += decoder.decode(chunk, { stream: true });
      if (sse) await events(false);
    },
    async flush() {
      if (done) return;
      text += decoder.decode();
      if (sse) await events(true);
      else await parse(text);
    },
  }));
}
