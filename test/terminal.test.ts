import { afterAll, beforeAll, expect, test } from "bun:test";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import type { Link, LinkHandlers } from "../src/control/link.ts";
import { listen } from "../src/control/listen.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { ensureLink } from "../src/client/link.ts";
import { exitCode, frame, FrameReader, sizeFrame, startFrame } from "../src/link/frames.ts";

const ENDPOINT = "ab".repeat(32);
const SERVICE_ENDPOINT = "cd".repeat(32);

/** A token is the name of the user. */
const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

/**
 * A sandbox with no network: it answers a start frame with the command as
 * output, it sends each input back, and "exit" in the input stops it with code 3.
 */
class FakeLink implements Link {
  readonly endpoint = SERVICE_ENDPOINT;
  opened: string[] = [];
  sizes: Array<[number, number]> = [];
  closed = 0;

  async open(endpoint: string, handlers: LinkHandlers) {
    this.opened.push(endpoint);
    const reader = new FrameReader();
    return {
      write: (bytes: Uint8Array) => {
        for (const { kind, data } of reader.push(bytes)) {
          const text = new TextDecoder().decode(data);
          if (kind === "s") handlers.data(frame("d", new TextEncoder().encode(`started ${text}`)));
          else if (kind === "w") this.sizes.push([new DataView(data.buffer).getUint16(0), new DataView(data.buffer).getUint16(2)]);
          else if (text === "exit") handlers.data(frame("x", new Uint8Array([0, 0, 0, 3])));
          else handlers.data(frame("d", data));
        }
      },
      close: () => void this.closed++,
    };
  }
}

const link = new FakeLink();
let service: ControlPlane;
let server: ReturnType<typeof listen>;
let now = new Date("2026-01-01T00:00:00Z");

beforeAll(async () => {
  service = new ControlPlane({
    store: new SqliteStore(),
    verifier,
    allowedUsers: new Set(["id-alice", "id-bob"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    linkEndpoint: link.endpoint,
    web: { tenantId: "tenant", clientId: "web-client", scope: "api://api-client/sand.use" },
    now: () => now,
  });
  server = listen(service, link, 0, "127.0.0.1");
});

afterAll(() => {
  // Do not wait: the promise of `stop` does not complete in the test runner.
  void server.stop(true);
});

const api = async (token: string, method: string, path: string, body?: unknown) => {
  const answer = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: answer.status, body: (await answer.json()) as any };
};

const record = { name: "one", backend: "docker", location: "laptop", state: "running", endpoint: ENDPOINT, command: ["sand-session", "omp", "sand-harness-omp"] };

test("frames: a reader joins the chunks of a stream", () => {
  const bytes = new Uint8Array([...frame("d", new Uint8Array([1, 2, 3])), ...sizeFrame(100, 30), ...startFrame({ argv: ["a"] })]);
  const reader = new FrameReader();
  const frames = [...reader.push(bytes.slice(0, 6)), ...reader.push(bytes.slice(6, 7)), ...reader.push(bytes.slice(7))];
  expect(frames.map((f) => f.kind)).toEqual(["d", "w", "s"]);
  expect([...frames[0]!.data]).toEqual([1, 2, 3]);
  expect([...frames[1]!.data]).toEqual([0, 100, 0, 30]);
  expect(exitCode(new Uint8Array([0, 0, 1, 0]))).toBe(256);
});

test("the web app gets its settings with no token", async () => {
  const config = await fetch(`http://127.0.0.1:${server.port}/v1/config`);
  expect(await config.json()).toEqual({ tenantId: "tenant", clientId: "web-client", scope: "api://api-client/sand.use" });
});

test("sandbox records: each engineer sees only the own records", async () => {
  expect((await api("alice", "GET", "/v1/link")).body).toEqual({ endpoint: SERVICE_ENDPOINT });
  expect((await api("alice", "PUT", "/v1/sandboxes/sbx_1", { name: "one" })).status).toBe(400);
  expect((await api("alice", "PUT", "/v1/sandboxes/sbx_1", { ...record, endpoint: "not an ID" })).status).toBe(400);
  expect((await api("alice", "PUT", "/v1/sandboxes/sbx_1", record)).status).toBe(200);
  // A part of the fields: the other fields stay.
  now = new Date("2026-01-01T00:01:00Z");
  expect((await api("alice", "PUT", "/v1/sandboxes/sbx_1", { state: "stopped" })).body.sandbox).toEqual({
    ...record, cloud: null, identity: null, credentialsOutside: false, state: "stopped", userId: "id-alice", sandboxId: "sbx_1", updatedAt: "2026-01-01T00:01:00.000Z",
    // 0.20.0: the time of the first PUT stays the create time.
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  const list = (await api("alice", "GET", "/v1/sandboxes")).body;
  expect(list.terminals).toBe(true);
  expect(list.sandboxes.map((s: any) => [s.name, s.state])).toEqual([["one", "stopped"]]);
  expect((await api("bob", "GET", "/v1/sandboxes")).body.sandboxes).toEqual([]);
  expect((await api("bob", "POST", "/v1/sandboxes/sbx_1/terminal")).status).toBe(404);
});

test("a sandbox changes only the endpoint and the state of its own record", async () => {
  const { token } = (await api("alice", "POST", "/v1/sandboxes/sbx_1/token")).body;
  const other = "ef".repeat(32);
  const changed = await api(token, "PUT", "/v1/sandboxes/sbx_1", { endpoint: other, state: "running", name: "evil", command: ["rm"] });
  expect(changed.status).toBe(200);
  expect(changed.body.sandbox).toMatchObject({ endpoint: other, state: "running", name: "one", command: record.command });
  expect((await api(token, "PUT", "/v1/sandboxes/sbx_2", { state: "running" })).status).toBe(403);
  expect((await api(token, "GET", "/v1/sandboxes")).status).toBe(403);
  expect((await api(token, "POST", "/v1/sandboxes/sbx_1/terminal")).status).toBe(403);
  await api("alice", "PUT", "/v1/sandboxes/sbx_1", { endpoint: ENDPOINT });
});

/** Open the terminal WebSocket. Collect the messages until the server closes it. */
async function terminal(ticket: string, id: string, script: (socket: WebSocket, output: () => string) => Promise<void>) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/v1/sandboxes/${id}/terminal?ticket=${encodeURIComponent(ticket)}`);
  socket.binaryType = "arraybuffer";
  let output = "";
  const texts: any[] = [];
  const closed = new Promise<void>((resolve, reject) => {
    socket.onclose = () => resolve();
    socket.onerror = () => reject(new Error("the WebSocket failed"));
  });
  socket.onmessage = (event) => {
    if (typeof event.data === "string") texts.push(JSON.parse(event.data));
    else output += new TextDecoder().decode(event.data as ArrayBuffer);
  };
  await new Promise((resolve) => (socket.onopen = resolve));
  await script(socket, () => output);
  await closed;
  return { output, texts };
}

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10);
  expect(condition()).toBe(true);
};

test("a terminal of the web app: ticket, start, input, size, exit", async () => {
  const { ticket } = (await api("alice", "POST", "/v1/sandboxes/sbx_1/terminal")).body;
  link.opened = [];
  const result = await terminal(ticket, "sbx_1", async (socket, output) => {
    socket.send(JSON.stringify({ type: "start", command: "agent", cols: 100, rows: 30 }));
    await until(() => output().includes("started"));
    socket.send(new TextEncoder().encode("hello"));
    socket.send(JSON.stringify({ type: "resize", cols: 50, rows: 20 }));
    await until(() => output().includes("hello"));
    socket.send(new TextEncoder().encode("exit"));
  });
  expect(link.opened).toEqual([ENDPOINT]);
  expect(link.sizes).toEqual([[50, 20]]);
  const start = JSON.parse(result.output.slice("started ".length, result.output.indexOf("hello")));
  expect(start).toMatchObject({ argv: record.command, cwd: "/workspace", cols: 100, rows: 30 });
  expect(result.texts).toEqual([{ type: "exit", code: 3 }]);

  // The shell does not use the command of the record.
  const second = (await api("alice", "POST", "/v1/sandboxes/sbx_1/terminal")).body.ticket;
  const shell = await terminal(second, "sbx_1", async (socket, output) => {
    socket.send(JSON.stringify({ type: "start", command: "shell" }));
    await until(() => output().includes("started"));
    socket.send(new TextEncoder().encode("exit"));
  });
  expect(shell.output).toContain('"argv":["bash","-l"]');
});

test("a ticket is good for one sandbox and for a short time", async () => {
  // The server calls this function before it accepts a WebSocket.
  const address = async (id: string, ticket: string) => {
    try {
      await service.openTerminal(id, ticket);
      return new Response(null, { status: 101 });
    } catch (error) {
      return service.errorResponse(error);
    }
  };
  expect((await address("sbx_1", "wrong")).status).toBe(401);
  await api("alice", "PUT", "/v1/sandboxes/sbx_9", record);
  const { ticket } = (await api("alice", "POST", "/v1/sandboxes/sbx_1/terminal")).body;
  expect((await address("sbx_1", ticket)).status).toBe(101);
  expect((await address("sbx_9", ticket)).status).toBe(401);
  now = new Date(now.getTime() + 61_000);
  expect((await address("sbx_1", ticket)).status).toBe(401);
});

test("a terminal upgrade rechecks the owner of an old ticket after admission is removed", async () => {
  const store = new SqliteStore();
  const sealer = await AesSealer.fromBase64(AesSealer.newKey());
  const options = { store, verifier, sealer, providers: [], linkEndpoint: SERVICE_ENDPOINT, now: () => new Date("2026-01-01T00:00:00Z") };
  const admitted = new ControlPlane({ ...options, allowedUsers: new Set(["id-alice", "id-bob"]) });
  const request = (method: string, path: string, user: string, body?: unknown) => new Request(`http://control.test${path}`, {
    method,
    headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect((await admitted.fetch(request("PUT", "/v1/sandboxes/old-ticket", "alice", record))).status).toBe(200);
  expect((await admitted.fetch(request("POST", "/v1/sandboxes/old-ticket/terminal", "bob"))).status).toBe(404);
  const answer = await admitted.fetch(request("POST", "/v1/sandboxes/old-ticket/terminal", "alice"));
  expect(answer.status).toBe(201);
  const { ticket } = await answer.json() as { ticket: string };
  expect((await admitted.openTerminal("old-ticket", ticket)).userId).toBe("id-alice");
  const denied = new ControlPlane({ ...options, allowedUsers: new Set(["id-bob"]) });
  const restarted = listen(denied, link, 0, "127.0.0.1");
  try {
    const response = await fetch(`http://127.0.0.1:${restarted.port}/v1/sandboxes/old-ticket/terminal?ticket=${encodeURIComponent(ticket)}`, {
      headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
    expect((await denied.fetch(request("POST", "/v1/sandboxes/old-ticket/terminal", "alice"))).status).toBe(403);
    try {
      await denied.openTerminal("another-sandbox", ticket);
      throw new Error("wrong-sandbox ticket was accepted");
    } catch (error) {
      expect(denied.errorResponse(error).status).toBe(401);
    }
  } finally {
    void restarted.stop(true);
    store.close();
  }
});

test("the delete of a sandbox removes its record, and a record with no endpoint gets no ticket", async () => {
  await api("alice", "PUT", "/v1/sandboxes/sbx_3", { ...record, name: "three", endpoint: null });
  expect((await api("alice", "POST", "/v1/sandboxes/sbx_3/terminal")).status).toBe(409);
  expect((await api("alice", "DELETE", "/v1/sandboxes/sbx_3")).status).toBe(200);
  // One name: the newest sandbox comes first (0.20.0).
  expect((await api("alice", "GET", "/v1/sandboxes")).body.sandboxes.map((s: any) => s.sandboxId)).toEqual(["sbx_9", "sbx_1"]);
});

test("ensureLink gives the allow list to the sandbox and reads the endpoint ID", async () => {
  const calls: string[][] = [];
  const engine = (stdout: string, code = 0) => ({
    async exec(_name: string, command: { argv: string[] }) {
      calls.push(command.argv);
      return { exitCode: code, stdout: new TextEncoder().encode(stdout), stderr: new Uint8Array() };
    },
  });
  expect(await ensureLink(engine(`${ENDPOINT}\n`), "one", [SERVICE_ENDPOINT, "bad"])).toBe(ENDPOINT);
  expect(calls[0]!.slice(3)).toEqual(["sh", SERVICE_ENDPOINT]);
  // An image with no connection program.
  expect(await ensureLink(engine("", 127), "one", [])).toBeNull();
});
