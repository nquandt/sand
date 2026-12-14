import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBackend } from "../src/backends/fake.ts";
import { Catalog } from "../src/engine/catalog.ts";
import { Engine } from "../src/engine/engine.ts";
import { agentKey, forgetComputer, heartbeat, HostAgent, hostDir, readComputer, writeComputer } from "../src/host/agent.ts";
import { HostOps, imageList } from "../src/host/ops.ts";
import {
  COMPUTER_LABEL,
  decodeReply,
  decodeRequest,
  encodeRequest,
  HostError,
  hostKey,
  MAX_SANDBOXES,
  type HostConnection,
  type HostReply,
} from "../src/host/protocol.ts";

/** The local agent (docs/host-agent.md): the fixed list of operations, its checks, and its files. */

const CONTROL = "ee".repeat(32);
const COMPUTER = "cmp_0123456789abcdef0123";
const id = (n: number) => `sbx_${n.toString(16).padStart(20, "0")}`;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("the local agent", () => {
  let engine: Engine;
  let reports: { id: string; state: string; endpoint?: string | null }[];
  let connected: string[];
  let revoked: number;
  let lines: string[];
  let agent: HostAgent;

  beforeEach(() => {
    engine = new Engine({ catalog: new Catalog(":memory:"), backends: [new FakeBackend({ kind: "docker" })] });
    reports = [];
    connected = [];
    revoked = 0;
    lines = [];
    const ops = new HostOps({
      engine,
      computerId: COMPUTER,
      images: imageList(["ghcr.io/acme/dev:1"]),
      credentials: "outside",
      version: "0.34.0",
      platform: "windows",
      docker: async () => "ok",
      connect: async (record) => {
        connected.push(record.id);
        return "ce".repeat(32);
      },
      report: async (record, endpoint) => {
        reports.push({ id: record.id, state: record.state, ...(endpoint !== undefined ? { endpoint } : {}) });
      },
    });
    agent = new HostAgent({ ops, controlEndpoint: () => CONTROL, revoked: () => (revoked += 1), log: (line) => lines.push(line) });
  });

  const send = async (op: string, args: unknown): Promise<HostReply> => decodeReply((await agent.handle(bytes({ v: 1, op, args }))).reply);
  const refusal = (reply: HostReply) => (reply.ok ? null : reply.error.code);

  test("an operation outside the list, or an argument outside the schema, is refused before any work", async () => {
    for (const [op, args] of [
      ["exec", { sandboxId: id(1), argv: ["sh"] }],
      ["docker", { args: ["run", "--privileged", "alpine"] }],
      ["toString", {}],
      ["__proto__", {}],
      ["create", { sandboxId: id(1), name: "a", harness: "omp", mounts: ["/:/host"] }],
      ["create", { sandboxId: id(1), name: "a", harness: "omp", image: "--privileged" }],
      ["create", { sandboxId: id(1), name: "a", harness: "omp", env: { A: "1" } }],
      ["create", { sandboxId: "sbx_../../etc", name: "a", harness: "omp" }],
      ["start", { sandboxId: id(1), command: ["sh"] }],
      ["ping", { extra: true }],
    ] as const) {
      const reply = await send(op, args);
      expect([op, refusal(reply)]).toEqual([op, "refused"]);
    }
    for (const raw of ["not json", '{"v":2,"op":"ping","args":{}}', '{"v":1,"op":"ping"}', "[]"]) {
      expect(refusal(decodeReply((await agent.handle(new TextEncoder().encode(raw))).reply))).toBe("refused");
    }
    expect(engine.list()).toEqual([]);
    expect(reports).toEqual([]);
  });

  test("the agent accepts only the endpoint of the control plane", () => {
    expect(agent.accepts(CONTROL)).toBe(true);
    expect(agent.accepts(CONTROL.toUpperCase())).toBe(true);
    expect(agent.accepts("ab".repeat(32))).toBe(false);
  });

  test("a connection from another endpoint is closed before a byte is read", async () => {
    const closes: bigint[] = [];
    let read = false;
    const connection = {
      remoteId: () => ({ toString: () => "ab".repeat(32) }),
      acceptBi: async () => {
        read = true;
        throw new Error("must not read");
      },
      close: (code: bigint) => closes.push(code),
    } as unknown as HostConnection;
    await agent.serve(connection);
    expect(read).toBe(false);
    expect(closes).toEqual([1n]);
    expect(lines[0]).toContain("refused a connection");
  });

  test("create, stop, start, agent and delete, on the sandboxes of this agent only", async () => {
    const made = await send("create", { sandboxId: id(1), name: "fix-login", harness: "omp" });
    expect(made).toEqual({ v: 1, ok: true, result: { sandboxId: id(1), state: "running", endpoint: "ce".repeat(32) } });
    const record = engine.get(id(1));
    expect(record.spec).toMatchObject({ name: "fix-login", backend: "docker", image: "sand-base:latest", harness: "omp", credentials: "outside", labels: { [COMPUTER_LABEL]: COMPUTER } });
    expect(connected).toEqual([id(1)]);
    expect(reports).toEqual([{ id: id(1), state: "running", endpoint: "ce".repeat(32) }]);

    expect(await send("stop", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "stopped" } });
    expect(refusal(await send("agent", { sandboxId: id(1) }))).toBe("bad_state");
    expect(await send("start", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "running" } });
    expect(await send("agent", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "running", endpoint: "ce".repeat(32) } });
    expect(reports.map((entry) => entry.state)).toEqual(["running", "stopped", "running", "running"]);

    // A sandbox of "sand new" on the same computer is not found for the agent.
    const own = await engine.create({ name: "mine", backend: "docker", image: "sand-base:latest" });
    for (const op of ["start", "stop", "delete", "agent"]) expect(refusal(await send(op, { sandboxId: own.id }))).toBe("not_found");
    expect(engine.get(own.id).state).toBe("running");

    expect(await send("ping", {})).toEqual({ v: 1, ok: true, result: { version: "0.34.0", platform: "windows", docker: "ok", sandboxes: 1 } });
    expect(await send("delete", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "deleted" } });
    expect(engine.list().map((entry) => entry.id)).toEqual([own.id]);
  });

  test("create: only an image of the list, a chat harness, a new ID, and at most 10 sandboxes", async () => {
    expect(refusal(await send("create", { sandboxId: id(1), name: "a", harness: "omp", image: "alpine:latest" }))).toBe("refused");
    expect(refusal(await send("create", { sandboxId: id(1), name: "a", harness: "nope" }))).toBe("refused");
    expect(await send("create", { sandboxId: id(1), name: "a", harness: "omp", image: "ghcr.io/acme/dev:1" })).toMatchObject({ ok: true });
    expect(engine.get(id(1)).spec.image).toBe("ghcr.io/acme/dev:1");
    expect(refusal(await send("create", { sandboxId: id(1), name: "b", harness: "omp" }))).toBe("conflict");
    for (let n = 2; n <= MAX_SANDBOXES; n += 1) expect(await send("create", { sandboxId: id(n), name: `s${n}`, harness: "omp" })).toMatchObject({ ok: true });
    expect(refusal(await send("create", { sandboxId: id(99), name: "over", harness: "omp" }))).toBe("conflict");
  });

  test("revoked: the answer, then the agent stops", async () => {
    const answer = await agent.handle(encodeRequest("revoked", {}));
    expect(answer.revoked).toBe(true);
    expect(decodeReply(answer.reply)).toEqual({ v: 1, ok: true, result: {} });
    // The stop is after the answer is sent (serve).
    expect(revoked).toBe(0);
    const writes: number[][] = [];
    const connection = {
      remoteId: () => ({ toString: () => CONTROL }),
      acceptBi: async () => ({
        recv: { readToEnd: async () => [...encodeRequest("revoked", {})] },
        send: { writeAll: async (data: number[]) => void writes.push(data), finish: async () => {} },
      }),
      closed: async () => "closed",
      close: () => {},
    } as unknown as HostConnection;
    await agent.serve(connection);
    expect(decodeReply(new Uint8Array(writes[0]!))).toEqual({ v: 1, ok: true, result: {} });
    expect(revoked).toBe(1);
  });
});

describe("the protocol", () => {
  test("a request round trip and the reply codes", () => {
    expect(decodeRequest(encodeRequest("start", { sandboxId: id(3) }))).toEqual({ op: "start", args: { sandboxId: id(3) } });
    // An unknown error code becomes "backend"; a reply that is not of the protocol is an error.
    expect(decodeReply(bytes({ v: 1, ok: false, error: { code: "evil", message: "x" } }))).toEqual({ v: 1, ok: false, error: { code: "backend", message: "x" } });
    expect(() => decodeReply(bytes({ v: 2, ok: true }))).toThrow(HostError);
    expect(() => decodeReply(new TextEncoder().encode("<html>"))).toThrow(HostError);
  });

  test("the host key comes from the link key and differs from it", () => {
    const link = "11".repeat(32);
    expect(hostKey(link)).toMatch(/^[0-9a-f]{64}$/);
    expect(hostKey(link)).not.toBe(link);
    expect(hostKey(link)).toBe(hostKey(link));
    expect(hostKey("22".repeat(32))).not.toBe(hostKey(link));
  });
});

describe("the files and the heartbeat of the agent", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sand-host-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("the key, the record and the token; forget removes them", () => {
    const key = agentKey(home);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(agentKey(home)).toBe(key);
    expect(readComputer(home)).toBeNull();
    writeComputer(home, { id: COMPUTER, name: "laptop", control: "https://control.test", controlEndpoint: CONTROL, images: ["sand-base:latest"] }, "cpt_secret");
    expect(readComputer(home)).toEqual({ computer: expect.objectContaining({ id: COMPUTER, controlEndpoint: CONTROL }), token: "cpt_secret" });
    expect(readFileSync(join(hostDir(home), "computer.json"), "utf8")).not.toContain("cpt_secret");
    if (process.platform !== "win32") expect(statSync(join(hostDir(home), "token")).mode & 0o777).toBe(0o600);
    forgetComputer(home);
    expect(readComputer(home)).toBeNull();
    expect(existsSync(join(hostDir(home), "key"))).toBe(false);
  });

  test("the heartbeat: ok with the host endpoint, revoked on 401, failed otherwise", async () => {
    const seen: Request[] = [];
    const answer = (status: number, body: unknown) => (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input as string, init));
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    const facts = { version: "0.34.0", platform: "linux" };
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(200, { controlEndpoint: CONTROL }))).toEqual({ kind: "ok", controlEndpoint: CONTROL });
    expect(seen[0]!.url).toBe("https://control.test/v1/computers/self/hello");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer cpt_x");
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(401, {}))).toEqual({ kind: "revoked" });
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(503, {}))).toEqual({ kind: "failed", reason: "status 503" });
    const down = (async () => {
      throw new Error("no network");
    }) as unknown as typeof fetch;
    expect(await heartbeat("https://control.test", "cpt_x", facts, down)).toEqual({ kind: "failed", reason: "no network" });
  });
});
