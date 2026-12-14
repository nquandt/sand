// The Sandboxes page and the terminal of the web app (packages/client-core/src/http.ts) against a real control plane on a
// local port: a fake cloud backend, and a fake link in place of the sandboxes. No browser.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import type { Link, LinkHandlers } from "../src/control/link.ts";
import { listen } from "../src/control/listen.ts";
import { AesSealer } from "../src/control/seal.ts";
import type { ProviderAdapter } from "../src/control/provider.ts";
import type { ReleaseStore } from "../src/control/release.ts";
import { ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { frame, FrameReader } from "../src/link/frames.ts";
import { HttpApi } from "@sand/client-core/http.ts";
import { Changes } from "./changes.ts";

const ENDPOINT = "ab".repeat(32);

/** A token is the name of the user. */
const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: "id-alice", tenant: "t", login: "alice@example.test" };
  },
};

/** A sandbox with no network: "started <start frame>", an echo of the input, and "exit" stops it with code 3. */
class EchoLink implements Link {
  readonly endpoint = "cd".repeat(32);
  sizes: Array<[number, number]> = [];
  async open(_endpoint: string, handlers: LinkHandlers) {
    const reader = new FrameReader();
    return {
      write: (bytes: Uint8Array) => {
        queueMicrotask(changes.bump);
        for (const { kind, data } of reader.push(bytes)) {
          const text = new TextDecoder().decode(data);
          if (kind === "s") handlers.data(frame("d", new TextEncoder().encode(`started ${text}`)));
          else if (kind === "w") this.sizes.push([new DataView(data.buffer, data.byteOffset).getUint16(0), new DataView(data.buffer, data.byteOffset).getUint16(2)]);
          else if (text === "exit") handlers.data(frame("x", new Uint8Array([0, 0, 0, 3])));
          else handlers.data(frame("d", data));
        }
      },
      close: () => {},
    };
  }
}

/** A device-code provider. The login completes on the second poll. */
class DeviceProvider implements ProviderAdapter<{ token: string }, { device: string }> {
  readonly name = "device";
  polls = 0;
  async startLogin() {
    return { prompt: { url: "https://provider.test/device", code: "ABCD-1234", needsInput: false, intervalSeconds: 1 }, pending: { device: "d1" } };
  }
  async pollLogin() {
    return ++this.polls < 2 ? null : { login: { token: "t" }, refreshAt: null };
  }
  async refresh(login: { token: string }) {
    return { login, refreshAt: null };
  }
}

/** A release of the CLI in memory: one program for linux-x64. */
const releases: ReleaseStore = {
  async manifest(version) {
    return {
      schema: 1, version, commit: null, builtAt: "2026-11-25T00:00:00Z",
      targets: { "linux-x64": { file: "sand-linux-x64", sha256: "ab".repeat(32), size: 4 } },
    };
  },
  async open(_version, file) {
    return file === "sand-linux-x64" ? { body: new Response("sand").body!, size: 4 } : null;
  },
};

const OTHER = "0b1e7c2a-0000-4000-8000-000000000002";

const link = new EchoLink();
let server: ReturnType<typeof listen>;
let api: HttpApi;
let base: string;

beforeAll(async () => {
  const service = new ControlPlane({
    store: new SqliteStore(),
    verifier,
    allowedUsers: new Set(["id-alice"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [new DeviceProvider()],
    adminUsers: new Set(["id-alice"]),
    releases,
    cloud: new FakeBackend({ kind: "azure" }),
    cloudImage: "sand-base",
    cloudLocation: "testregion",
    linkEndpoint: link.endpoint,
  });
  server = listen(service, link, 0, "127.0.0.1");
  base = `http://127.0.0.1:${server.port}`;
  api = new HttpApi({ baseUrl: base, token: async () => "alice" });
});

afterAll(() => {
  // Do not wait: the promise of `stop` does not complete in the test runner.
  void server.stop(true);
});

/** Each frame of the link and each call of the terminal handlers: the waits of the terminal tests look again after each one. */
const changes = new Changes();

describe("the Sandboxes page", () => {
  test("make, stop, start, and delete a cloud sandbox; a sandbox of a computer is not owned", async () => {
    await fetch(`${base}/v1/sandboxes/sbx_local`, {
      method: "PUT",
      headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: JSON.stringify({ name: "local", backend: "docker", location: "laptop", state: "running", endpoint: ENDPOINT, command: ["sand-session", "omp"] }),
    });
    await api.createSandbox({ name: "web", harness: "omp" });
    // 0.20.0: a name is not unique. A second "web" is a new sandbox, with its own ID, labels and start time.
    await api.createSandbox({ name: "web" });
    let overview = await api.getSandboxes();
    const webs = overview.sandboxes.filter((s) => s.name === "web");
    expect(webs).toHaveLength(2);
    expect(new Set(webs.map((s) => s.id)).size).toBe(2);
    for (const s of webs) expect(s).toMatchObject({ labels: {}, createdAt: expect.any(Number) });
    await api.deleteSandbox(webs.find((s) => s.harness === null)!.id);

    overview = await api.getSandboxes();
    expect(overview.terminals).toBe(true);
    expect(overview.cloud).toEqual({ backend: "azure", image: "sand-base", location: "testregion" });
    const web = overview.sandboxes.find((s) => s.name === "web")!;
    expect(web).toMatchObject({ owned: true, state: "running", backend: expect.objectContaining({ id: "azure" }), location: "testregion" });
    expect(overview.sandboxes.find((s) => s.name === "local")).toMatchObject({ owned: false, hasAgent: true, reachable: true, location: "laptop" });

    await api.stopSandbox(web.id);
    overview = await api.getSandboxes();
    expect(overview.sandboxes.find((s) => s.id === web.id)?.state).toBe("stopped");
    await api.startSandbox(web.id);
    overview = await api.getSandboxes();
    expect(overview.sandboxes.find((s) => s.id === web.id)?.state).toBe("running");

    await api.deleteSandbox(web.id);
    overview = await api.getSandboxes();
    expect(overview.sandboxes.map((s) => s.name)).toEqual(["local"]);
    // The New session page gets the same list.
    expect((await api.listSandboxes()).map((s) => s.id)).toEqual(["sbx_local"]);
  });
});

describe("archive on the Sandboxes page", () => {
  test("a sandbox whose sessions are all archived shows archived, and a restore brings its session back", async () => {
    const service = new ControlPlane({
      store: new SqliteStore(),
      sessions: await sqliteSessionStore(),
      verifier,
      allowedUsers: new Set(["id-alice"]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    });
    const own = listen(service, link, 0, "127.0.0.1");
    try {
      const url = `http://127.0.0.1:${own.port}`;
      const client = new HttpApi({ baseUrl: url, token: async () => "alice" });
      await fetch(`${url}/v1/sandboxes/sbx_arch`, {
        method: "PUT",
        headers: { authorization: "Bearer alice", "content-type": "application/json" },
        body: JSON.stringify({ name: "arch", backend: "docker", location: "laptop", state: "running", endpoint: ENDPOINT, command: null }),
      });
      // The list makes the terminal session of the sandbox.
      const session = (await client.listSessions()).find((s) => s.title === "arch")!;
      expect(session.mode).toBe("terminal");
      const card = async () => (await client.getSandboxes()).sandboxes.find((s) => s.id === "sbx_arch")!;
      expect((await card()).archive).toEqual({ sessionId: session.id, archived: false });

      await client.archiveSession(session.id, true);
      expect((await card()).archive).toEqual({ sessionId: session.id, archived: true });
      expect((await client.listSessions()).map((s) => s.id)).not.toContain(session.id);

      await client.archiveSession(session.id, false);
      expect((await card()).archive).toEqual({ sessionId: session.id, archived: false });
      expect((await client.listSessions()).map((s) => s.id)).toContain(session.id);
    } finally {
      void own.stop(true);
    }
  });
});

describe("the Settings page", () => {
  test("a device-code login: start, pending, then ok", async () => {
    expect(await api.listLogins()).toEqual([expect.objectContaining({ provider: "device", kind: "model", flow: "service", status: "none" })]);
    const started = await api.startLogin("device");
    if (started.status === "ok") throw new Error("a device-code login needs a step of the person");
    const { prompt, ticket } = started;
    expect(prompt).toMatchObject({ url: "https://provider.test/device", code: "ABCD-1234" });
    expect(await api.pollLogin("device", ticket)).toBe("pending");
    expect(await api.pollLogin("device", ticket)).toBe("ok");
    expect((await api.listLogins())[0]?.status).toBe("ok");
    await expect(api.pollLogin("device", "not-a-ticket")).rejects.toMatchObject({ status: 400 });
  });

  test("an administrator: the account flag, the user list, add and disable a user", async () => {
    expect((await api.getAccount()).admin).toBe(true);
    expect((await api.listUsers()).map((u) => u.objectId)).toContain("id-alice");
    expect(await api.putUser(OTHER, { email: "bob@example.test", enabled: true })).toMatchObject({ objectId: OTHER, enabled: true, admin: false, source: "managed" });
    expect((await api.putUser(OTHER, { email: "bob@example.test", enabled: false })).enabled).toBe(false);
    expect((await api.listUsers()).find((u) => u.objectId === OTHER)).toMatchObject({ email: "bob@example.test", enabled: false });
    await expect(api.putUser("not-a-uuid", { email: "x@example.test", enabled: true })).rejects.toMatchObject({ status: 400 });
  });

  test("the CLI: the release and a download address that works without a sign-in", async () => {
    const release = await api.getRelease();
    expect(release?.targets).toEqual(["linux-x64"]);
    const download = await api.getDownload("linux-x64");
    expect(download.control).toBe(base);
    expect(download.sha256).toBe("ab".repeat(32));
    const answer = await fetch(download.address);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("sand");
  });
});

describe("the terminal", () => {
  const output = () => {
    let text = "";
    const decoder = new TextDecoder();
    const events: string[] = [];
    return {
      get text() { return text; },
      events,
      handlers: {
        onOpen: () => void (events.push("open"), changes.bump()),
        onData: (bytes: Uint8Array) => void ((text += decoder.decode(bytes)), changes.bump()),
        onExit: (code: number) => void (events.push(`exit ${code}`), changes.bump()),
        onError: (message: string) => void (events.push(`error ${message}`), changes.bump()),
        onClose: () => void (events.push("close"), changes.bump()),
      },
    };
  };

  test("a shell: start with the size, input, resize, and the exit code", async () => {
    const out = output();
    const term = api.openTerminal("sbx_local", "shell", { cols: 100, rows: 30 }, out.handlers);
    await changes.when(() => out.text.includes("started"));
    expect(out.events).toEqual(["open"]);
    expect(out.text).toContain("bash");
    term.send("hello");
    await changes.when(() => out.text.includes("hello"));
    term.resize(120, 40);
    await changes.when(() => link.sizes.some(([c, r]) => c === 120 && r === 40));
    term.send("exit");
    await changes.when(() => out.events.includes("close"));
    expect(out.events).toEqual(["open", "exit 3", "close"]);
  });

  test("the agent command of the sandbox; close() from the page", async () => {
    const out = output();
    const term = api.openTerminal("sbx_local", "agent", { cols: 80, rows: 24 }, out.handlers);
    await changes.when(() => out.text.includes("started"));
    expect(out.text).toContain("sand-session");
    term.close();
    await changes.when(() => out.events.includes("close"));
    expect(out.events).toEqual(["open", "close"]);
  });

  test("no such sandbox: an error, then close, and no WebSocket", async () => {
    const out = output();
    let sockets = 0;
    const other = new HttpApi({ baseUrl: base, token: async () => "alice", webSocket: (url) => { sockets++; return new WebSocket(url); } });
    other.openTerminal("sbx_none", "shell", { cols: 80, rows: 24 }, out.handlers);
    await changes.when(() => out.events.includes("close"));
    expect(out.events[0]).toMatch(/^error /);
    expect(sockets).toBe(0);
  });
});
