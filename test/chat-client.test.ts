/**
 * `sand chat`: the terminal client (src/cli/chat.ts) against an in-process control plane and the fake bridge
 * (docs/ui-plan.md, phase 3c, step 4). The client uses the HttpApi of the web app, as the CLI does.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { chatClient, decision } from "../src/cli/chat.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore as ServerSessions } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { HttpApi } from "@sand/client-core/http.ts";
import { FakeBridge } from "./fake-bridge.ts";
import { FakeLink } from "./fake-link.ts";

/** The lines that the person types. `end()` closes the input, as Ctrl+D does. */
class Lines implements AsyncIterable<string> {
  private readonly waiting: string[] = [];
  private wake: (() => void) | null = null;
  private done = false;
  type(line: string) { this.waiting.push(line); this.wake?.(); }
  end() { this.done = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    while (true) {
      const line = this.waiting.shift();
      if (line !== undefined) { yield line; continue; }
      if (this.done) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
}

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";

let userToken: (oid: string) => Promise<string>;
let verifier: EntraVerifier;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
  userToken = (oid) =>
    new SignJWT({ oid, tid: TENANT, scp: "sand.use", preferred_username: `${oid}@test` })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(CLIENT)
      .setExpirationTime("5m")
      .sign(privateKey);
});

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

describe("sand chat: the terminal client", () => {
  let store: SqliteStore;
  let sessions: ServerSessions;
  let service: ControlPlane;
  let link: FakeLink;
  let alice: string;
  /** The open stream bodies. `drop()` breaks them, as a lost network connection does. */
  let open: AbortController[];
  /** The requests that the client sent, as "METHOD path". */
  let sent: string[];
  /** True: the next answer of a prompt POST goes missing after the control plane did the command. */
  let loseNextPromptAnswer: boolean;
  const stops: (() => void)[] = [];
  const bridges: FakeBridge[] = [];

  const transport = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    sent.push(`${request.method} ${url.pathname}`);
    const response = await service.fetch(request);
    if (request.method === "POST" && url.pathname.endsWith("/prompts") && loseNextPromptAnswer) {
      loseNextPromptAnswer = false;
      throw new TypeError("network error: the answer went missing");
    }
    if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) return response;
    const cut = new AbortController();
    open.push(cut);
    const pipe = new TransformStream<Uint8Array, Uint8Array>();
    void response.body.pipeTo(pipe.writable, { signal: cut.signal }).catch(() => {});
    return new Response(pipe.readable, { status: response.status, headers: response.headers });
  };

  const drop = () => {
    for (const cut of open.splice(0)) cut.abort();
  };

  async function setUp(resyncGap = 100) {
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    link = new FakeLink();
    service = new ControlPlane({
      link,
      linkEndpoint: link.endpoint,
      store,
      sessions,
      allowedUsers: new Set([ALICE]),
      sessionStreams: { heartbeatMs: 50, resyncGap },
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    });
    alice = await userToken(ALICE);
  }

  beforeEach(async () => {
    open = [];
    sent = [];
    loseNextPromptAnswer = false;
    await setUp();
  });

  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    for (const bridge of bridges.splice(0)) bridge.disconnect();
    drop();
  });

  const client = () => new HttpApi({ baseUrl: "http://control.test", token: async () => alice, fetch: transport, retryMs: [10, 20] });

  /** A session of Alice, made with the client, with a connected fake bridge. */
  async function withBridge(api: HttpApi, script?: ConstructorParameters<typeof FakeBridge>[3]) {
    const { id } = await api.createSession({ repos: [], backendId: "docker", harness: "fake", environment: "", prompt: "" });
    const sandboxId = `sbx-${id}`;
    await sessions.setRuntime(id, { currentSandboxId: sandboxId });
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    const bridge = new FakeBridge(service.fetch, id, token, script);
    bridges.push(bridge);
    await bridge.connect();
    return id;
  }

  /** Start the client on a session. `out()` is all the text that it wrote. */
  function terminal(api: HttpApi, id: string) {
    let text = "";
    const lines = new Lines();
    const exit = chatClient(api, id, { write: (t) => { text += t; }, lines });
    return { lines, exit, out: () => text };
  }

  test("a prompt line: the client shows the turn, and the web client sees the same session", async () => {
    const api = client();
    const id = await withBridge(api);
    const t = terminal(api, id);
    await until(() => t.out().includes("Type /help"), "the start of the client");
    t.lines.type("list the files");
    await until(() => t.out().includes("done: list the files") && t.out().trimEnd().endsWith("-- idle (review)"), "the end of the turn");
    expect(t.out()).toContain("> list the files");

    const web = await client().getSession(id);
    expect(web?.items.map((item) => ("text" in item ? item.text : ""))).toEqual(["list the files", "done: list the files"]);

    t.lines.type("/quit");
    expect(await t.exit).toBe(0);
  });

  test("an interactive client: the idle hint shows once, Ctrl+C stops the turn, a second one exits", async () => {
    const api = client();
    const id = await withBridge(api);
    let text = "";
    const lines = new Lines();
    let interrupt = () => {};
    const exit = chatClient(api, id, { write: (t) => { text += t; }, lines, onInterrupt: (h) => (interrupt = h), close: () => lines.end() });
    await until(() => text.includes("Type a prompt and press Enter."), "the hint");
    expect(text.split("Type a prompt and press Enter.").length).toBe(2);
    interrupt(); // idle: exits
    expect(await exit).toBe(0);
  });

  test("an approval: the client shows the request, and /allow closes it", async () => {
    const api = client();
    const id = await withBridge(api, async (p, bridge) => {
      await bridge.emit([
        { type: "item.upsert", item: { kind: "tool_call", id: "tc1", name: "bash", status: "running", detail: { type: "shell", command: "rm -rf build" } } },
        { type: "request.opened", request: { id: "r1", kind: "permission", title: "Run rm -rf build?", toolCallItemId: "tc1" } },
      ], p.promptId);
      const answer = (await bridge.resolution("r1")) as { type: string };
      return [
        { type: "request.closed", requestId: "r1", outcome: answer.type === "allow_once" ? "allowed" : "denied" },
        { type: "item.upsert", item: { kind: "tool_call", id: "tc1", name: "bash", status: "completed", detail: { type: "shell", command: "rm -rf build", output: "", exitCode: 0 } } },
      ];
    });
    const t = terminal(api, id);
    t.lines.type("clean");
    await until(() => t.out().includes("? Run rm -rf build?"), "the request");
    expect(t.out()).toContain("[bash] running: rm -rf build");
    expect(t.out()).toContain("/allow, /always, or /deny");

    t.lines.type("/allow");
    await until(() => t.out().includes("[bash] completed"), "the end of the tool call");
    expect(t.out()).toContain("(request allowed)");
    t.lines.end();
    expect(await t.exit).toBe(0);
  });

  test("the commands: // sends a slash text, an unknown command shows an error, /queue and /help", async () => {
    const api = client();
    const id = await withBridge(api);
    const t = terminal(api, id);
    t.lines.type("//compact");
    await until(() => t.out().includes("done: /compact"), "the slash text at the agent");
    t.lines.type("/nothing");
    await until(() => t.out().includes('error: no command "/nothing"'), "the error");
    t.lines.type("/queue");
    await until(() => t.out().includes("No prompt waits."), "the queue");
    t.lines.type("/help");
    await until(() => t.out().includes("/interrupt"), "the help");
    t.lines.end();
    expect(await t.exit).toBe(0);
  });
});

test("decision: the request commands give the decisions of the session API", () => {
  const permission = { id: "r", kind: "permission" as const, title: "Run?" };
  expect(decision("allow", "", permission)).toEqual({ type: "allow_once" });
  expect(decision("always", "", permission)).toEqual({ type: "allow_session" });
  expect(decision("deny", "not now", permission)).toEqual({ type: "deny", message: "not now" });
  const question = {
    id: "q", kind: "question" as const, title: "Choose",
    questions: [
      { id: "a", text: "Color?", options: ["red", "blue"], multiSelect: false },
      { id: "b", text: "Sizes?", options: ["S", "M", "L"], multiSelect: true },
    ],
  };
  expect(decision("answer", "2 | 1, 3, XL", question)).toEqual({ type: "answer", values: [["blue"], ["S", "L", "XL"]] });
  expect(decision("answer", "green", { id: "c", kind: "choice", title: "Pick", options: ["x", "y"] })).toEqual({ type: "answer", values: [["green"]] });
  expect(() => decision("answer", "", question)).toThrow("/answer needs a value");
});
