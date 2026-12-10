import { afterAll, beforeAll, expect, test } from "bun:test";
import { ControlBackend } from "../src/backends/control.ts";
import { FakeBackend } from "../src/backends/fake.ts";
import { ControlClient } from "../src/client/control.ts";
import { connectsAtCreate, TOKEN_PATH } from "../src/client/gateway.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { listen } from "../src/control/listen.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { backendConformance } from "./conformance.ts";

/**
 * The cloud sandboxes of the control plane: the service owns the backend, and
 * the `sand` CLI and the web app are clients. The backend here is the fake.
 */

/** A token is the name of the user. */
const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

const cloud = new FakeBackend({ kind: "azure" });
const store = new SqliteStore();
let server: ReturnType<typeof listen>;
let url: string;

beforeAll(async () => {
  const service = new ControlPlane({
    store,
    verifier,
    allowedUsers: new Set(["id-alice", "id-bob"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud,
    cloudImage: "sand-base",
    cloudLocation: "testregion",
    linkEndpoint: "cd".repeat(32),
  });
  server = listen(service, undefined, 0, "127.0.0.1");
  url = `http://127.0.0.1:${server.port}`;
  process.env.SAND_CONTROL_TOKEN = "alice";
});

afterAll(() => {
  // Do not wait: the promise of `stop` does not complete in the test runner.
  void server.stop(true);
});

const api = async (token: string, method: string, path: string, body?: unknown) => {
  const answer = await fetch(`${url}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: answer.status, body: (await answer.json()) as any };
};

// The CLI backend is correct only if the same suite passes as for the direct backends.
backendConformance("control plane (fake cloud)", {
  make: () => new ControlBackend(new ControlClient({ url, clientId: "client" }), "/no-home"),
  image: "sand-base",
});

test("the web app makes a cloud sandbox, and the service prepares it", async () => {
  expect((await api("alice", "GET", "/v1/sandboxes")).body.cloud).toEqual({ backend: "azure", image: "sand-base", location: "testregion" });
  expect((await api("alice", "POST", "/v1/sandboxes", { name: "Bad Name" })).status).toBe(400);
  expect((await api("alice", "POST", "/v1/sandboxes", { name: "web", harness: "nothing" })).status).toBe(400);

  const made = await api("alice", "POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true });
  expect(made.status).toBe(201);
  const sandbox = made.body.sandbox;
  expect(sandbox).toMatchObject({
    name: "web", backend: "azure", location: "testregion", state: "running",
    command: ["sand-session", "omp", "sand-harness-omp"],
    cloud: { generation: 1, image: "sand-base", harness: "omp" },
  });
  expect(sandbox.sandboxId).toMatch(/^sbx_[0-9a-f]{20}$/);
  // The owner is a label of the placement.
  const [placement] = (await cloud.list()).filter((info) => info.sandboxId === sandbox.sandboxId);
  expect(placement?.name).toBe("web");

  // The sandbox has a token for this service. The token is good, and it is the token of this sandbox.
  const file = await fetch(`${url}/v1/sandboxes/${sandbox.sandboxId}/file?path=${encodeURIComponent(TOKEN_PATH)}`, {
    headers: { authorization: "Bearer alice" },
  });
  const [address, token] = (await file.text()).split("\n");
  expect(address).toBe(url);
  expect((await api(token!, "GET", "/v1/me")).body.sandboxId).toBe(sandbox.sandboxId);

  // A name is not unique (0.20.0): a second "web" is a new sandbox.
  const second = await api("alice", "POST", "/v1/sandboxes", { name: "web" });
  expect(second.status).toBe(201);
  expect(second.body.sandbox.sandboxId).not.toBe(sandbox.sandboxId);
  const webs = (await api("alice", "GET", "/v1/sandboxes?name=web")).body.sandboxes as any[];
  expect(webs.map((s) => s.sandboxId).sort()).toEqual([second.body.sandbox.sandboxId, sandbox.sandboxId].sort());
  expect((await api("alice", "DELETE", `/v1/sandboxes/${second.body.sandbox.sandboxId}`)).status).toBe(200);
});

test("an engineer cannot touch the cloud sandbox of a different engineer", async () => {
  const id = (await api("alice", "GET", "/v1/sandboxes")).body.sandboxes.find((s: any) => s.name === "web").sandboxId;
  expect((await api("bob", "GET", `/v1/sandboxes/${id}`)).status).toBe(404);
  expect((await api("bob", "POST", `/v1/sandboxes/${id}/exec`, { argv: ["echo", "x"] })).status).toBe(404);
  expect((await api("bob", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(404);
  expect((await api("bob", "DELETE", `/v1/sandboxes/${id}/placement`)).body).toEqual({ removed: false });
  // A sandbox token cannot use these paths.
  const { token } = (await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body;
  expect((await api(token, "POST", `/v1/sandboxes/${id}/exec`, { argv: ["echo", "x"] })).status).toBe(403);
  expect((await api(token, "POST", "/v1/sandboxes", { name: "child" })).status).toBe(403);
  // A record from the CLI cannot give a placement to itself.
  await api("bob", "PUT", "/v1/sandboxes/sbx_b1", { name: "mine", backend: "azure", location: "x", state: "running", cloud: { ref: "fake-1", generation: 1 } });
  expect((await api("bob", "POST", "/v1/sandboxes/sbx_b1/exec", { argv: ["echo", "x"] })).status).toBe(404);
});

test("stop, start, and delete from the web app", async () => {
  const id = (await api("alice", "GET", "/v1/sandboxes")).body.sandboxes.find((s: any) => s.name === "web").sandboxId;
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/stop`)).body.sandbox.state).toBe("stopped");
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/exec`, { argv: ["echo", "x"] })).status).toBe(409);
  // The list has the state that the backend reports.
  await cloud.start({ backend: "azure", ref: (await store.getSandbox("id-alice", id))!.cloud!.ref, generation: 1 });
  expect((await api("alice", "GET", `/v1/sandboxes/${id}`)).body.sandbox.state).toBe("running");
  await api("alice", "POST", `/v1/sandboxes/${id}/stop`);
  const started = await api("alice", "POST", `/v1/sandboxes/${id}/start`, { prepare: true });
  expect(started.body.sandbox.state).toBe("running");
  const echo = await api("alice", "POST", `/v1/sandboxes/${id}/exec`, { argv: ["echo", "hello"] });
  expect(Buffer.from(echo.body.stdout, "base64").toString()).toBe("hello\n");

  const { token } = (await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body;
  expect((await api("alice", "DELETE", `/v1/sandboxes/${id}`)).status).toBe(200);
  expect((await cloud.list()).some((info) => info.sandboxId === id)).toBe(false);
  expect((await api("alice", "GET", `/v1/sandboxes/${id}`)).status).toBe(404);
  expect((await api(token, "GET", "/v1/me")).status).toBe(401);
  const actions = (await store.listAudit?.(100))?.map((event: any) => event.action) ?? [];
  if (actions.length > 0) expect(actions).toEqual(expect.arrayContaining(["sandbox.create", "sandbox.stop", "sandbox.start", "sandbox.remove"]));
});

test("sand new gives a cloud sandbox its token with no harness: the Docker tunnel reads it", () => {
  // The fault of 0.20.1: "sand new <name> --backend azure" (no --harness) left no ~/.sand/token, and docker got a 502.
  expect(connectsAtCreate({ backend: "azure", control: true })).toBe(true);
  // Without a control plane there is no token to give.
  expect(connectsAtCreate({ backend: "azure", control: false })).toBe(false);
  // A local sandbox with no harness and the credentials inside stays as before: no token.
  expect(connectsAtCreate({ backend: "docker", control: true })).toBe(false);
  expect(connectsAtCreate({ backend: "docker", control: true, credentials: "outside" })).toBe(true);
  expect(connectsAtCreate({ backend: "docker", control: true, harness: "omp" })).toBe(true);
});
