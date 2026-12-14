import { afterAll, beforeAll, expect, test } from "bun:test";
import { AzureBackend, azureState } from "../src/backends/azure.ts";
import { toInfo } from "../src/backends/control.ts";
import { FakeBackend } from "../src/backends/fake.ts";
import type { CloudSandbox } from "../src/client/control.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { listen } from "../src/control/listen.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

/**
 * The states of a cloud sandbox on the control plane (docs/web.md, "Sandbox states"): a start in progress, an idle
 * stop by the backend, a stop by the person, and a state that sand does not know.
 */

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

/** A start of the backend waits for `release`; `entered` tells that a start waits. */
let gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
gate.release.resolve();
const cloud = new FakeBackend({
  kind: "azure",
  startGate: () => {
    gate.entered.resolve();
    return gate.release.promise;
  },
});
/** Hold the next starts of the backend until `release` resolves. */
function holdStarts() {
  gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  return gate;
}
const store = new SqliteStore();
let server: ReturnType<typeof listen>;
let url: string;

beforeAll(async () => {
  const service = new ControlPlane({
    store,
    verifier,
    allowedUsers: new Set(["id-alice"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud,
    cloudImage: "sand-base",
    cloudLocation: "testregion",
    linkEndpoint: "cd".repeat(32),
  });
  server = listen(service, undefined, 0, "127.0.0.1");
  url = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  void server.stop(true);
});

const api = async (method: string, path: string, body?: unknown) => {
  const answer = await fetch(`${url}${path}`, {
    method,
    headers: { authorization: "Bearer alice", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: answer.status, body: (await answer.json()) as any };
};

const make = async (name: string): Promise<{ id: string; ref: string }> => {
  const made = await api("POST", "/v1/sandboxes", { name, harness: "omp" });
  expect(made.status).toBe(201);
  return { id: made.body.sandbox.sandboxId, ref: made.body.sandbox.cloud.ref };
};

const echo = (id: string) => api("POST", `/v1/sandboxes/${id}/exec`, { argv: ["echo", "hi"] });

test("a new sandbox is running", async () => {
  const { id } = await make("state-new");
  const got = await api("GET", `/v1/sandboxes/${id}`);
  expect(got.body.sandbox).toMatchObject({ state: "running", cloud: { desired: "running" } });
});

test("an exec during a start waits for the start", async () => {
  const { id } = await make("state-exec-start");
  expect((await api("POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
  const starts = cloud.stateStarts;
  const held = holdStarts();
  const start = api("POST", `/v1/sandboxes/${id}/start`);
  await held.entered.promise;
  // The start is in progress: the sandbox is starting, not stopped.
  expect((await api("GET", `/v1/sandboxes/${id}`)).body.sandbox.state).toBe("starting");
  // The exec waits for the start; the start ends when the backend has started the sandbox.
  const execing = echo(id);
  held.release.resolve();
  const exec = await execing;
  expect(exec.status).toBe(200);
  expect(Buffer.from(exec.body.stdout, "base64").toString()).toBe("hi\n");
  expect((await start).body.sandbox.state).toBe("running");
  expect(cloud.stateStarts).toBe(starts + 1);
});

test("two starts at the same time make one start", async () => {
  const { id } = await make("state-two-starts");
  expect((await api("POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
  const starts = cloud.stateStarts;
  const held = holdStarts();
  const both = Promise.all([api("POST", `/v1/sandboxes/${id}/start`), api("POST", `/v1/sandboxes/${id}/start`)]);
  await held.entered.promise;
  held.release.resolve();
  const [first, second] = await both;
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(cloud.stateStarts).toBe(starts + 1);
});

test("an idle stop by the backend: the sandbox is idle, and the next exec resumes it", async () => {
  const { id, ref } = await make("state-idle");
  // Azure stops a sandbox after a time with no activity; the person did not stop it.
  cloud.setState(ref, "stopped", "Stopped");
  const got = await api("GET", `/v1/sandboxes/${id}`);
  expect(got.body.sandbox.state).toBe("idle");
  expect(toInfo(got.body.sandbox as CloudSandbox)?.state).toBe("running");
  const starts = cloud.stateStarts;
  const exec = await echo(id);
  expect(exec.status).toBe(200);
  expect(cloud.stateStarts).toBe(starts + 1);
  expect((await api("GET", `/v1/sandboxes/${id}`)).body.sandbox.state).toBe("running");
});

test("a stop by the person: the exec does not resume the sandbox", async () => {
  const { id } = await make("state-stopped");
  const stopped = await api("POST", `/v1/sandboxes/${id}/stop`);
  expect(stopped.body.sandbox).toMatchObject({ state: "stopped", cloud: { desired: "stopped" } });
  const starts = cloud.stateStarts;
  const exec = await echo(id);
  expect(exec.status).toBe(409);
  expect(exec.body.error.message).toContain("start it first");
  expect(cloud.stateStarts).toBe(starts);
});

test("a state that sand does not know is unknown, never stopped", async () => {
  const { id, ref } = await make("state-unknown");
  cloud.setState(ref, "unknown", "Hibernating");
  const got = await api("GET", `/v1/sandboxes/${id}`);
  expect(got.body.sandbox.state).toBe("unknown");
  const exec = await echo(id);
  expect(exec.status).toBe(409);
  expect(exec.body.error.message).toContain("Hibernating");
  cloud.setState(ref, "running");
});

test("the Azure state names", () => {
  expect(azureState("Running")).toBe("running");
  expect(azureState("Stopped")).toBe("stopped");
  expect(azureState("Failed")).toBe("failed");
  expect(azureState("Resuming")).toBe("starting");
  expect(azureState("Stopping")).toBe("stopping");
  expect(azureState("Hibernating")).toBe("unknown");
  expect(azureState(undefined)).toBe("unknown");
});

test("the CLI maps the state of the control plane", () => {
  const base = { sandboxId: "s", name: "n", backend: "azure", location: "l", endpoint: null, command: null, updatedAt: "" };
  const cloudPart = { ref: "r", generation: 1, image: "i", harness: null };
  const info = (state: CloudSandbox["state"]) => toInfo({ ...base, state, cloud: cloudPart })?.state ?? null;
  expect(info("idle")).toBe("running");
  expect(info("starting")).toBe("starting");
  expect(info("unknown")).toBe("unknown");
  expect(info("stopped")).toBe("stopped");
  expect(info("retired")).toBe("stopped");
  expect(info("lost")).toBeNull();
  expect(info("creating")).toBeNull();
});

/** An Azure backend with a scripted API: `states` are the answers of the reads after each resume. */
const scriptedAzure = (initial: string, afterResume: string[][]) => {
  const backend = new AzureBackend({ startSettleMs: 1 });
  const script = { state: initial, resumes: 0, reads: [] as string[] };
  const api = {
    get: async (id: string) => {
      const state = script.reads.shift() ?? script.state;
      script.state = state;
      return { id, state, labels: {} };
    },
    resume: async () => {
      script.reads = [...(afterResume[script.resumes] ?? ["Running"])];
      script.resumes++;
    },
  };
  (backend as unknown as { api: unknown }).api = api;
  return { backend, script };
};

test("the Azure start reads the state again: an idle stop at the time of the start makes one more resume", async () => {
  // After the first resume the wait reads "Running", then Azure stops the sandbox again; the second resume holds.
  const { backend, script } = scriptedAzure("Stopped", [["Running", "Stopped"], ["Running"]]);
  await backend.start({ backend: "azure", ref: "r1", generation: 1 });
  expect(script.resumes).toBe(2);
  expect(script.state).toBe("Running");
});

test("the Azure start of a running sandbox does not resume it", async () => {
  const { backend, script } = scriptedAzure("Running", []);
  await backend.start({ backend: "azure", ref: "r2", generation: 1 });
  expect(script.resumes).toBe(0);
});

test("the Azure start refuses a failed sandbox with the Azure state", async () => {
  const { backend } = scriptedAzure("Failed", []);
  await expect(backend.start({ backend: "azure", ref: "r3", generation: 1 })).rejects.toThrow('"Failed"');
});
