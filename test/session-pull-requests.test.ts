import { beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { FakeBackend } from "../src/backends/fake.ts";
import { pullRequestLines } from "../src/cli/sessions.ts";
import type { McpGateway } from "../src/contract/gateway.ts";
import { SERVICE_ROLE, type ServiceApp, type ServiceEvent } from "../src/contract/service.ts";
import { MAX_SESSION_PULL_REQUESTS, Session } from "../src/contract/session.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import type { Gateway } from "../src/control/gateway.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { OBSERVE_LIMIT, observeAnswer, pullRequestCalls, pullRequestOfResult, type PullRequestCall } from "../src/control/pull-requests.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { openDatabase, SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** The pull requests of a session (docs/git.md, "The pull requests of a session"). */

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const toolCall = (name: string, args: Record<string, unknown>, id: unknown = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const textResult = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const create = (args: Record<string, unknown> = {}): PullRequestCall => ({ tool: "github__create_pull_request", kind: "create", args });

/** The full answer of the GitHub REST API to `POST /repos/{owner}/{repo}/pulls` (the fields that count). */
const GITHUB_FULL = {
  id: 1001, number: 7, html_url: "https://github.com/octo/app/pull/7", url: "https://api.github.com/repos/octo/app/pulls/7",
  draft: true, head: { ref: "agent/builder/fix" }, base: { ref: "main" }, title: "Fix",
};

/** The full answer of Azure DevOps to a create (GitPullRequest). */
const ADO_FULL = {
  pullRequestId: 42,
  repository: { id: "r-guid", name: "Web App", url: "https://dev.azure.com/contoso/p-guid/_apis/git/repositories/r-guid", project: { id: "p-guid", name: "Shop" } },
  sourceRefName: "refs/heads/agent/builder/x", targetRefName: "refs/heads/main", isDraft: false,
  url: "https://dev.azure.com/contoso/p-guid/_apis/git/repositories/r-guid/pullRequests/42",
};

/** A stream of the chunks, each a text. */
const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

/** Read a stream of `observeAnswer` to its end; give the text and what `seen` got. */
async function observe(chunks: string[], type: string, calls: Map<string, PullRequestCall>) {
  const seen: { tool: string; result: unknown }[] = [];
  const out = observeAnswer(streamOf(...chunks), type, calls, async (call, result) => {
    seen.push({ tool: call.tool, result });
  });
  return { text: await new Response(out).text(), seen };
}

describe("the calls of a request body", () => {
  test("only tools/call with an id that create or update a pull request, by the name after the gateway prefix", () => {
    const calls = pullRequestCalls(encode([
      toolCall("github__create_pull_request", { owner: "octo", repo: "app" }, 1),
      toolCall("ado__repo_create_pull_request", { repositoryId: "x" }, "a"),
      toolCall("github__update_pull_request", { pullNumber: 7 }, 3),
      toolCall("github__list_pull_requests", {}, 4),
      toolCall("github__merge_pull_request", {}, 5),
      { jsonrpc: "2.0", method: "tools/call", params: { name: "github__create_pull_request", arguments: {} } },
      { jsonrpc: "2.0", id: 6, method: "tools/list" },
    ]));
    expect([...calls.entries()].map(([key, call]) => [key, call.tool, call.kind])).toEqual([
      ["1", "github__create_pull_request", "create"],
      ['"a"', "ado__repo_create_pull_request", "create"],
      ["3", "github__update_pull_request", "update"],
    ]);
    expect(pullRequestCalls(new TextEncoder().encode("not json")).size).toBe(0);
    expect(pullRequestCalls(undefined).size).toBe(0);
  });
});

describe("the calls: the same list as the policy (pullRequestTool)", () => {
  test("repo_pull_request_write of @azure-devops/mcp 2.11.1: create and update by action; reviewers, votes and auto-complete are not recorded", () => {
    const calls = pullRequestCalls(encode([
      toolCall("ado__repo_pull_request_write", { action: "create", isDraft: true }, 1),
      toolCall("ado__repo_pull_request_write", { action: "update", pullRequestId: 4, title: "x" }, 2),
      toolCall("ado__repo_pull_request_write", { action: "vote", pullRequestId: 4, vote: "Approved" }, 3),
      toolCall("ado__repo_pull_request_write", { action: "update_reviewers", pullRequestId: 4 }, 4),
      toolCall("ado__repo_pull_request_write", { action: "update", pullRequestId: 4, autoComplete: true }, 5),
      toolCall("github__create_pull_request_with_copilot", { owner: "o", repo: "r" }, 6),
      toolCall("github__pull_request_review_write", { method: "create" }, 7),
    ]));
    expect([...calls.entries()].map(([key, call]) => [key, call.kind])).toEqual([["1", "create"], ["2", "update"]]);
  });

  test("the create answer of repo_pull_request_write (2.11.1): repository and project as names; the project picks the repository", () => {
    const ado: PullRequestCall = { tool: "ado__repo_pull_request_write", kind: "create", args: { action: "create" } };
    // The fields of trimPullRequest(pr, true) in dist/tools/repositories.js of @azure-devops/mcp 2.11.1.
    const answer = textResult({
      pullRequestId: 12, codeReviewId: 12, repository: "api", status: 1, statusName: "Active",
      createdBy: { displayName: "Agent", uniqueName: "agent@example.test" }, creationDate: "2026-12-14T10:00:00Z", closedDate: null,
      title: "Fix", description: "", isDraft: true, sourceRefName: "refs/heads/agent/y", targetRefName: "refs/heads/main", project: "Shop",
    });
    expect(pullRequestOfResult(ado, answer, ["dev.azure.com/contoso/Shop/api", "dev.azure.com/contoso/Other/api"])).toEqual({
      host: "dev.azure.com", repository: "dev.azure.com/contoso/Shop/api", number: 12,
      url: "https://dev.azure.com/contoso/Shop/_git/api/pullrequest/12", head: "agent/y", base: "main", draft: true,
    });
    expect(pullRequestOfResult(ado, answer, ["dev.azure.com/contoso/Other/api"])).toBeNull();
  });
});

describe("the pull request of a result", () => {
  test("GitHub: the full answer of the host", () => {
    expect(pullRequestOfResult(create(), textResult(GITHUB_FULL))).toEqual({
      host: "github.com", repository: "octo/app", number: 7, url: "https://github.com/octo/app/pull/7", head: "agent/builder/fix", base: "main", draft: true,
    });
    // structuredContent first.
    expect(pullRequestOfResult(create(), { content: [], structuredContent: GITHUB_FULL })?.number).toBe(7);
  });

  test("GitHub: a short answer { id, url } takes head, base and draft from the arguments of the call only for the same repository", () => {
    const short = textResult({ id: "1001", url: "https://github.com/octo/app/pull/8" });
    expect(pullRequestOfResult(create({ owner: "Octo", repo: "App", head: "agent/x", base: "main", draft: true }), short)).toEqual({
      host: "github.com", repository: "octo/app", number: 8, url: "https://github.com/octo/app/pull/8", head: "agent/x", base: "main", draft: true,
    });
    // The arguments name another repository: the answer counts, the arguments do not.
    expect(pullRequestOfResult(create({ owner: "evil", repo: "app", head: "agent/x", base: "main", draft: true }), short)).toEqual({
      host: "github.com", repository: "octo/app", number: 8, url: "https://github.com/octo/app/pull/8", head: null, base: null, draft: null,
    });
  });

  test("GitHub: the REST address and a GitHub Enterprise Server", () => {
    expect(pullRequestOfResult(create(), textResult({ url: "https://api.github.com/repos/octo/app/pulls/9" }))?.url).toBe("https://github.com/octo/app/pull/9");
    expect(pullRequestOfResult(create(), textResult({ html_url: "https://ghe.example.test/team/svc/pull/3", number: 3 }))).toMatchObject({
      host: "ghe.example.test", repository: "ghe.example.test/team/svc", number: 3, url: "https://ghe.example.test/team/svc/pull/3",
    });
  });

  test("no pull request: an error, text that is not JSON, no address, a number that does not agree, http", () => {
    expect(pullRequestOfResult(create(), { ...textResult(GITHUB_FULL), isError: true })).toBeNull();
    expect(pullRequestOfResult(create(), { content: [{ type: "text", text: "Created https://github.com/octo/app/pull/7" }] })).toBeNull();
    expect(pullRequestOfResult(create(), textResult({ id: 1 }))).toBeNull();
    expect(pullRequestOfResult(create(), textResult({ ...GITHUB_FULL, number: 8 }))).toBeNull();
    expect(pullRequestOfResult(create(), textResult({ html_url: "http://github.com/octo/app/pull/7" }))).toBeNull();
    expect(pullRequestOfResult(create(), textResult({ html_url: "https://github.com/octo/app/issues/7" }))).toBeNull();
    expect(pullRequestOfResult(create(), null)).toBeNull();
  });

  test("Azure DevOps: the full answer; the organization from the REST address", () => {
    const ado: PullRequestCall = { tool: "ado__repo_create_pull_request", kind: "create", args: {} };
    expect(pullRequestOfResult(ado, textResult(ADO_FULL))).toEqual({
      host: "dev.azure.com", repository: "dev.azure.com/contoso/Shop/Web App", number: 42,
      url: "https://dev.azure.com/contoso/Shop/_git/Web%20App/pullrequest/42", head: "agent/builder/x", base: "main", draft: false,
    });
    const web = { ...ADO_FULL, repository: { name: "api", webUrl: "https://contoso.visualstudio.com/Shop/_git/api" } };
    expect(pullRequestOfResult(ado, textResult(web))?.repository).toBe("dev.azure.com/contoso/Shop/api");
  });

  test("Azure DevOps: a short answer with the repository name: the one repository of the session with that name", () => {
    const ado: PullRequestCall = { tool: "ado__repo_create_pull_request", kind: "create", args: {} };
    const short = textResult({ pullRequestId: 5, repository: "api", sourceRefName: "refs/heads/agent/y", targetRefName: "refs/heads/main", isDraft: true });
    expect(pullRequestOfResult(ado, short, ["octo/app", "dev.azure.com/contoso/Shop/api"])?.url).toBe("https://dev.azure.com/contoso/Shop/_git/api/pullrequest/5");
    expect(pullRequestOfResult(ado, short, ["dev.azure.com/contoso/Shop/api", "dev.azure.com/contoso/Other/api"])).toBeNull();
    expect(pullRequestOfResult(ado, short, [])).toBeNull();
  });
});

describe("the reader of the answer stream", () => {
  const calls = pullRequestCalls(encode([toolCall("github__create_pull_request", {}, 1), toolCall("github__create_pull_request", {}, "two")]));

  test("JSON: a batch answer; the bytes pass unchanged; another id is not taken", async () => {
    const body = JSON.stringify([
      { jsonrpc: "2.0", id: 1, result: textResult(GITHUB_FULL) },
      { jsonrpc: "2.0", id: 9, result: textResult(GITHUB_FULL) },
      { jsonrpc: "2.0", id: "two", error: { code: -1, message: "no" } },
    ]);
    const { text, seen } = await observe([body.slice(0, 10), body.slice(10)], "application/json", calls);
    expect(text).toBe(body);
    expect(seen.map((item) => item.tool)).toEqual(["github__create_pull_request"]);
  });

  test("an event stream: events split across chunks, CRLF, many data lines", async () => {
    const first = `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\r\n\r\n`;
    const result = JSON.stringify({ jsonrpc: "2.0", id: "two", result: textResult(GITHUB_FULL) });
    // Two data lines, cut after a comma: joined with a line break, they are still the same JSON.
    const cut = result.indexOf(",") + 1;
    const second = `event: message\ndata: ${result.slice(0, cut)}\ndata: ${result.slice(cut)}\n\n`;
    const whole = first + second;
    const chunks = [whole.slice(0, 7), whole.slice(7, first.length - 1), whole.slice(first.length - 1, first.length + 30), whole.slice(first.length + 30)];
    const { text, seen } = await observe(chunks, "text/event-stream", calls);
    expect(text).toBe(whole);
    expect(seen).toHaveLength(1);
    expect(pullRequestOfResult(create(), seen[0]!.result)?.number).toBe(7);
  });

  test("a last event with no blank line; nothing read past the limit", async () => {
    const event = `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: textResult(GITHUB_FULL) })}`;
    expect((await observe([event], "text/event-stream", calls)).seen).toHaveLength(1);
    const big = "x".repeat(OBSERVE_LIMIT + 1);
    const { text, seen } = await observe([big, `\n\n${event}\n\n`], "text/event-stream", calls);
    expect(text.length).toBe(big.length + event.length + 4);
    expect(seen).toHaveLength(0);
  });

  test("a seen that throws does not break the stream", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: textResult(GITHUB_FULL) });
    const out = observeAnswer(streamOf(body), "application/json", calls, async () => {
      throw new Error("the store is down");
    });
    const errors = console.error;
    console.error = () => {};
    try {
      expect(await new Response(out).text()).toBe(body);
    } finally {
      console.error = errors;
    }
  });
});

describe("the CLI lines", () => {
  test("one line for each pull request", () => {
    expect(pullRequestLines([
      { host: "github.com", repository: "octo/app", number: 7, url: "https://github.com/octo/app/pull/7", head: "agent/x", base: "main", draft: true, sandboxId: "s", createdAt: "t", updatedAt: "t" },
      { host: "github.com", repository: "octo/app", number: 8, url: "https://github.com/octo/app/pull/8", head: null, base: null, draft: null, sandboxId: "s", createdAt: "t", updatedAt: "t" },
    ])).toEqual([
      "Pull request: https://github.com/octo/app/pull/7 (octo/app#7, agent/x -> main, draft)",
      "Pull request: https://github.com/octo/app/pull/8 (octo/app#8)",
    ]);
  });
});

// ---------------------------------------------------------------- through the relay of the control plane

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const SERVICE = "33333333-3333-3333-3333-333333333333";
const OTHER_SERVICE = "44444444-4444-4444-4444-444444444444";
const SERVICE_PRINCIPAL = "77777777-7777-7777-7777-777777777777";
const ALICE = "aaaaaaaa-0000-0000-0000-00000000000a";
const SANDBOX_LINK = "ab".repeat(32);
const GATEWAY_URL = "https://switchboard.example.test";
const SERVICES: ServiceApp[] = [
  { appId: SERVICE, name: "planner", modes: ["delegated", "app"] },
  { appId: OTHER_SERVICE, name: "nightly", modes: ["app"] },
];
const GATEWAYS: McpGateway[] = [{ name: "corp", url: GATEWAY_URL, auth: { kind: "entra", audience: "api://switchboard" }, default: true }];

let verifier: EntraVerifier;
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "pr-test", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
});

const signed = (claims: Record<string, unknown>) =>
  new SignJWT({ tid: TENANT, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "pr-test" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("5m")
    .sign(privateKey);

class LinkedCloud extends FakeBackend {
  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) {
      return { exitCode: 0, stdout: new TextEncoder().encode(`${SANDBOX_LINK}\n`), stderr: new Uint8Array() };
    }
    if (request.argv[0] === "sh") return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    return super.exec(placement, request);
  }
}

/** A fake link that tells when the control plane first runs a command in a sandbox (the sandbox then has its record). */
class SignalLink extends FakeLink {
  readonly ran = Promise.withResolvers<void>();
  constructor() {
    super();
    const { runs, ran } = this;
    runs.push = (...items: string[][]) => {
      const count = Array.prototype.push.apply(runs, items);
      ran.resolve();
      return count;
    };
  }
}

/** A control plane with the gateway `corp`; a session that the service made for Alice (OBO) with a new sandbox. */
async function setup(answer: (body: string) => Response) {
  const db = openDatabase(":memory:");
  const source = { read: () => db, write: async () => db };
  const store = new SqliteStore(source);
  const link = new SignalLink();
  const gateway: Gateway = { async handle() { return Response.json({ ok: true }); }, close() {} };
  const sessions = await sqliteSessionStore(source);
  const cloud = new LinkedCloud({ kind: "azure", requestRules: true });
  const relayFetch = (async (_input: string | URL | Request, init?: RequestInit) =>
    answer(init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "")) as typeof fetch;
  const service = new ControlPlane({
    store, sessions, verifier, services: SERVICES, allowedUsers: new Set([ALICE]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [], cloud, cloudLocation: "testregion",
    linkEndpoint: link.endpoint, link, gateway, relayTokens: { token: async () => "mi-token" }, relayFetch, gateways: GATEWAYS,
  });
  const obo = await signed({ oid: ALICE, scp: "sand.use", azp: SERVICE, preferred_username: "alice@example.test" });
  const made = await service.fetch(new Request("https://control.test/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${obo}`, "content-type": "application/json" },
    body: JSON.stringify({
      harness: "omp", backend: "azure", sandbox: { new: { name: "pr-box" } }, labels: { "planner/run": "r-1" },
      policy: { git: "push-branch", branchPrefix: "agent/builder/", pullRequest: "draft", repositories: ["octo/app"] },
    }),
  }));
  expect(made.status).toBe(201);
  const created = (await made.json()) as { sandbox: { sandboxId: string }; session: { id: string } };
  // The sandbox gets its record and its egress rules before the bridge starts (the first command through the link).
  await link.ran.promise;
  const entry = await store.getSandbox(ALICE, created.sandbox.sandboxId);
  const rule = (cloud.rules.get(entry!.cloud!.ref) ?? []).find((item) => item.path === "/relay/*");
  expect(rule).toBeDefined();
  const sandboxToken = rule!.headers.authorization!.replace(/^Bearer /, "");
  const relay = (body: unknown) =>
    service.fetch(new Request("https://control.test/relay/corp/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${sandboxToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    }));
  const get = async (path: string, token: string) => {
    const answer = await service.fetch(new Request(`https://control.test${path}`, { headers: { authorization: `Bearer ${token}` } }));
    expect(answer.status).toBe(200);
    return answer.json() as Promise<any>;
  };
  const app = (client: string) => signed({ oid: SERVICE_PRINCIPAL, sub: SERVICE_PRINCIPAL, roles: [SERVICE_ROLE], azp: client, idtyp: "app" });
  return { service, store, sessions, relay, get, obo, app, sandboxId: created.sandbox.sandboxId, sessionId: created.session.id };
}

describe("the relay records the pull requests of the session", () => {
  test("a create through the gateway: the session shows it, the feed has pull_request.opened for its service only", async () => {
    const { relay, get, obo, app, sandboxId, sessionId } = await setup((body) => {
      const id = JSON.parse(body).id;
      const result = JSON.stringify({ jsonrpc: "2.0", id, result: textResult({ id: "1001", url: "https://github.com/octo/app/pull/7" }) });
      return new Response(`event: message\ndata: ${result}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const answer = await relay(toolCall("github__create_pull_request", { owner: "octo", repo: "app", head: "agent/builder/fix", base: "main", draft: true }, 11));
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("pull/7");

    const { session } = await get(`/v1/sessions/${sessionId}`, obo);
    const pullRequests = Session.parse(session).pullRequests;
    expect(pullRequests).toEqual([{
      host: "github.com", repository: "octo/app", number: 7, url: "https://github.com/octo/app/pull/7", head: "agent/builder/fix", base: "main",
      draft: true, sandboxId, createdAt: expect.any(String), updatedAt: expect.any(String),
    }]);
    // The list has it too.
    const list = await get("/v1/sessions", obo);
    expect(list.sessions.find((item: { id: string }) => item.id === sessionId).pullRequests).toHaveLength(1);

    // The feed: only with include=pull_requests, and only for the service of the session.
    const plain = (await get("/v1/events?wait=0", await app(SERVICE))).events as ServiceEvent[];
    expect(plain.some((event) => event.type === "pull_request.opened")).toBe(false);
    const events = (await get("/v1/events?wait=0&include=pull_requests", await app(SERVICE))).events as ServiceEvent[];
    const opened = events.filter((event) => event.type === "pull_request.opened");
    expect(opened).toEqual([{
      cursor: expect.any(Number), sessionId, type: "pull_request.opened", labels: { "planner/run": "r-1" }, at: pullRequests[0]!.createdAt,
      pullRequest: { host: "github.com", repository: "octo/app", number: 7, url: "https://github.com/octo/app/pull/7", head: "agent/builder/fix", base: "main", draft: true, sandboxId },
    }]);
    const other = (await get("/v1/events?wait=0&include=pull_requests", await app(OTHER_SERVICE))).events as ServiceEvent[];
    expect(other).toEqual([]);

    // The same create answer again: no second row, no second event.
    await (await relay(toolCall("github__create_pull_request", { owner: "octo", repo: "app" }, 12))).text();
    expect((await get(`/v1/sessions/${sessionId}`, obo)).session.pullRequests).toHaveLength(1);
    expect(((await get("/v1/events?wait=0&include=pull_requests", await app(SERVICE))).events as ServiceEvent[]).filter((event) => event.type === "pull_request.opened")).toHaveLength(1);
  });

  test("an update changes the row; an error, a refused call and another tool record nothing", async () => {
    let reply: (id: unknown) => unknown = () => ({});
    const { relay, get, obo, sessionId } = await setup((body) => {
      const id = JSON.parse(body).id;
      return Response.json({ jsonrpc: "2.0", id, result: reply(id) });
    });
    // An error of the host: nothing.
    reply = () => ({ ...textResult(GITHUB_FULL), isError: true });
    await (await relay(toolCall("github__create_pull_request", { owner: "octo", repo: "app", draft: true }, 1))).text();
    // Another tool with a pull request in its answer: nothing.
    reply = () => textResult(GITHUB_FULL);
    await (await relay(toolCall("github__pull_request_read", { owner: "octo", repo: "app", pullNumber: 7 }, 2))).text();
    // Refused by the policy (pullRequest "draft"): the call does not leave Sand, nothing.
    const refused = await relay(toolCall("github__create_pull_request", { owner: "octo", repo: "app", draft: false }, 3));
    expect(JSON.stringify(await refused.json())).toContain("is refused");
    // An update of a pull request that the session did not open: nothing.
    await (await relay(toolCall("github__update_pull_request", { owner: "octo", repo: "app", pullNumber: 7, base: "dev" }, 4))).text();
    expect((await get(`/v1/sessions/${sessionId}`, obo)).session.pullRequests).toEqual([]);

    await (await relay(toolCall("github__create_pull_request", { owner: "octo", repo: "app", draft: true }, 5))).text();
    reply = () => textResult({ id: "1001", url: "https://github.com/octo/app/pull/7" });
    await (await relay(toolCall("github__update_pull_request", { owner: "octo", repo: "app", pullNumber: 7, base: "dev" }, 6))).text();
    const [pr] = (await get(`/v1/sessions/${sessionId}`, obo)).session.pullRequests;
    expect(pr).toMatchObject({ number: 7, head: "agent/builder/fix", base: "dev", draft: true });
  });

  test("the store keeps at most MAX_SESSION_PULL_REQUESTS for one session", async () => {
    const { sessions, sessionId, sandboxId } = await setup(() => Response.json({}));
    const pr = (number: number) => ({ host: "github.com", repository: "octo/app", number, url: `https://github.com/octo/app/pull/${number}`, head: null, base: null, draft: null });
    for (let number = 1; number <= MAX_SESSION_PULL_REQUESTS; number++) expect(await sessions.recordPullRequest(sessionId, sandboxId, "create", pr(number))).toBe("opened");
    expect(await sessions.recordPullRequest(sessionId, sandboxId, "create", pr(MAX_SESSION_PULL_REQUESTS + 1))).toBeNull();
    expect(await sessions.recordPullRequest(sessionId, sandboxId, "update", pr(1))).toBe("updated");
    expect(await sessions.recordPullRequest("no-such-session", sandboxId, "create", pr(1))).toBeNull();
  });
});
