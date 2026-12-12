import { beforeEach, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { AZURE_ENV_PATH, CLAUDE_ENV_PATH, connectSandbox, GIT_CONFIG_PATH, needHttpsControl, OUTSIDE_TOKEN, TOKEN_PATH, type ControlApi } from "../src/client/gateway.ts";
import type { CreateRequest } from "../src/contract/backend.ts";
import { type ExecRequest, type Placement, SandError } from "../src/contract/types.ts";
import { parseAgentSettings } from "../src/control/agents.ts";
import { FORWARD_HOSTS } from "../src/control/forward.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { EGRESS_GRACE_MS } from "../src/control/egress-ticket.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

/**
 * Credentials outside the sandbox (docs/agent-identity.md): a cloud backend with
 * request rules gets the sandbox token in its rules, and the sandbox gets only a placeholder.
 */

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

/** A fake backend that keeps each input that goes into a sandbox: the spec, the files and the commands. */
class RecordingBackend extends FakeBackend {
  inputs: string[] = [];
  /** The count of the calls of setRules. */
  ruleCalls = 0;
  /** True: setRules fails. */
  failRules = false;
  constructor() {
    super({ kind: "azure", requestRules: true });
    const rules = this.requestRules!;
    const setRules = rules.setRules.bind(rules);
    rules.setRules = async (placement, list) => {
      this.ruleCalls += 1;
      if (this.failRules) throw new SandError("backend", "the rules did not change");
      return setRules(placement, list);
    };
  }
  override async create(request: CreateRequest): Promise<Placement> {
    this.inputs.push(JSON.stringify(request));
    return super.create(request);
  }
  override async putFile(placement: Placement, path: string, data: Uint8Array, mode?: number): Promise<void> {
    this.inputs.push(`${path}\n${new TextDecoder().decode(data)}`);
    return super.putFile(placement, path, data, mode);
  }
  override async exec(placement: Placement, request: ExecRequest) {
    this.inputs.push(JSON.stringify({ ...request, stdin: request.stdin && new TextDecoder().decode(request.stdin) }));
    return super.exec(placement, request);
  }
}

const TENANT = "00000000-0000-0000-0000-000000000001";
const AGENT = "00000000-0000-0000-0000-0000000000a1";
const settings = parseAgentSettings(
  JSON.stringify({
    blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
    identities: [{ name: "agent-demo-dev", blueprint: "dev", clientId: AGENT, users: ["*"], local: true }],
  }),
);

let cloud: RecordingBackend;
let store: SqliteStore;
let service: ControlPlane;
/** The clock of the control plane runs this much ahead of the real one (the grace of a replaced ticket). */
let ahead: number;
/** The requests that the forward path sent, and the answer that the fake Azure host gives. */
let sent: { url: string; method: string; headers: Record<string, string>; body: string; redirect?: string }[];
let upstream: () => Response;
let entraCalls: number;

beforeEach(async () => {
  ahead = 0;
  cloud = new RecordingBackend();
  store = new SqliteStore();
  service = new ControlPlane({
    store,
    verifier,
    allowedUsers: new Set(["id-alice", "id-bob"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud,
    cloudImage: "sand-base",
    cloudLocation: "testregion",
    now: () => new Date(Date.now() + ahead),
    // The tests use "http://control.test". A real control plane needs "https:" for the credentials outside.
    plainRules: true,
    agents: {
      settings,
      tenantId: TENANT,
      tokens: {
        async token(identity, resource) {
          entraCalls += 1;
          return { accessToken: `real:${identity.clientId}:${resource}`, expiresOn: 1_900_000_000 };
        },
      },
    },
    forwardFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : "";
      const headers = Object.fromEntries(new Headers(init!.headers));
      sent.push({ url: String(input), method: init!.method!, headers, body, redirect: init!.redirect });
      return upstream();
    }) as typeof fetch,
  });
  sent = [];
  entraCalls = 0;
  upstream = () => Response.json({ value: [] });
});

async function api(token: string, method: string, path: string, body?: unknown) {
  const answer = await service.fetch(
    new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: answer.status, body: (await answer.json()) as any };
}

/** The egress ticket in the rules of the control plane host. The rules have the path limits. */
function ruleToken(ref: string): string {
  const rules = cloud.rules.get(ref) ?? [];
  expect(rules.slice(0, 4).map((rule) => [rule.host, rule.scheme, rule.path, rule.methods])).toEqual([
    ["control.test", "http", "/gateway/*", undefined],
    ["control.test", "http", "/git/*", undefined],
    ["control.test", "http", "/bridge/*", undefined],
    ["control.test", "http", "/identity/token", ["GET"]],
  ]);
  const token = rules[0]!.headers.authorization!.replace(/^Bearer /, "");
  expect(rules[1]!.headers).toEqual({ authorization: `Bearer ${token}` });
  expect(rules[2]!.headers).toEqual({ authorization: `Bearer ${token}` });
  expect(rules[3]!.headers).toEqual({ "x-identity-header": token });
  return token;
}

/**
 * The status of a call on a path of the egress rules (GET /bridge/v1/program): 401 if the service refuses the
 * credential, else 200. An egress ticket is valid only on those paths, never on "/v1".
 */
async function egress(token: string): Promise<number> {
  const answer = await service.fetch(new Request("http://control.test/bridge/v1/program", { headers: { authorization: `Bearer ${token}` } }));
  return answer.status === 401 ? 401 : 200;
}

const refOf = async (id: string) => (await store.getSandbox("id-alice", id))!.cloud!.ref;

test("the service prepares a cloud sandbox: the token is in the rules, not in the sandbox", async () => {
  const made = await api("alice", "POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true });
  expect(made.status).toBe(201);
  const id = made.body.sandbox.sandboxId as string;
  expect(made.body.sandbox.credentialsOutside).toBe(true);
  expect((await api("alice", "GET", `/v1/sandboxes/${id}`)).body.sandbox.credentialsOutside).toBe(true);
  expect((await api("alice", "GET", "/v1/sandboxes")).body.sandboxes[0].credentialsOutside).toBe(true);

  const token = ruleToken(await refOf(id));
  expect(token).toMatch(/^sbe_/);
  expect(await egress(token)).toBe(200);
  // The ticket is not a token of "/v1".
  expect((await api(token, "GET", "/v1/me")).status).toBe(401);
  // No input of the sandbox has a token.
  expect(cloud.inputs.length).toBeGreaterThan(3);
  for (const input of cloud.inputs) expect(input).not.toContain("sbt_");
  const file = await service.fetch(
    new Request(`http://control.test/v1/sandboxes/${id}/file?path=${encodeURIComponent(TOKEN_PATH)}`, { headers: { authorization: "Bearer alice" } }),
  );
  expect(await file.text()).toBe(`http://control.test\n${OUTSIDE_TOKEN}\n`);
});

test("a second token request keeps the token and the rules, and gives the answer at once", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  expect(cloud.rules.has(ref)).toBe(false);

  // The path that the CLI uses (also a CLI of version 0.4.0, with no body): the answer has no token.
  const first = await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  expect(first.status).toBe(201);
  expect(first.body).toEqual({ token: OUTSIDE_TOKEN, sandboxId: id, credentialsOutside: true, rules: "set" });
  const one = ruleToken(ref);
  expect(cloud.ruleCalls).toBe(1);

  const second = await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  expect(second.body).toEqual({ token: OUTSIDE_TOKEN, sandboxId: id, credentialsOutside: true, rules: "kept" });
  expect(cloud.ruleCalls).toBe(1);
  expect(ruleToken(ref)).toBe(one);
  expect(await egress(one)).toBe(200);
  // The record in the answers has no data of the rules.
  expect((await api("alice", "GET", `/v1/sandboxes/${id}`)).body.sandbox.rules).toBeUndefined();

  // A request with the placeholder did not go through the proxy. The message names the command that sets the rules again.
  const placeholder = await api(OUTSIDE_TOKEN, "GET", "/v1/me");
  expect(placeholder.status).toBe(401);
  expect(placeholder.body.error.message).toContain("egress proxy");
  expect(placeholder.body.error.message).toContain('"sand agent <name> --new-token"');

  const audit = (await store.listAudit(100)).filter((event) => event.action === "sandbox.token");
  expect(audit.map((event) => (event.detail as any).rules)).toEqual(["kept", "set"]);
  for (const event of audit) expect(JSON.stringify(event)).not.toContain("sbt_");
});

test("two token requests at the same time set the rules one time", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const answers = await Promise.all([1, 2, 3].map(() => api("alice", "POST", `/v1/sandboxes/${id}/token`)));
  expect(answers.map((answer) => answer.body.rules).sort()).toEqual(["kept", "kept", "set"]);
  expect(cloud.ruleCalls).toBe(1);
});

/** A child token of the token record of the rules of a sandbox, as an earlier version of the service made it. */
async function oldChild(id: string, sandboxId = "sbx_child"): Promise<string> {
  const child = `sbt_child_${sandboxId}`;
  await store.putSandboxToken({
    hash: await hashToken(child),
    userId: "id-alice",
    sandboxId,
    parentHash: (await store.getSandbox("id-alice", id))!.rules!.hash,
    createdAt: new Date().toISOString(),
    revokedAt: null,
  });
  return child;
}

test("a sandbox with the credentials outside cannot get a token for a delegated sandbox", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(await refOf(id));
  const denied = await api(one, "POST", "/v1/sandboxes/sbx_new/token");
  expect(denied.status).toBe(401);
  expect(denied.body.error.message).toContain("paths of the egress rules");
  expect(JSON.stringify(denied.body)).not.toContain("sbt_");
  expect(await store.getSandbox("id-alice", "sbx_new")).toBeNull();
  // The ticket of the rules is not valid on any path of "/v1".
  for (const [method, path] of [["GET", "/v1/sandboxes"], ["GET", `/v1/sandboxes/${id}`], ["GET", "/v1/link"], ["PUT", `/v1/sandboxes/${id}`]]) {
    expect((await api(one, method!, path!, method === "PUT" ? { state: "running" } : undefined)).status).toBe(401);
  }
  expect((await api(one, "GET", "/v1/me")).status).toBe(401);
  expect(await egress(one)).toBe(200);
  // The local mode is the same.
  const local = await outsideLocal("sbx_out2");
  const answer = (await api("alice", "POST", `/v1/sandboxes/${local}/token`, { proxy: "local", held: null })).body;
  expect((await api(answer.token, "POST", "/v1/sandboxes/sbx_new/token")).status).toBe(403);
});

test("a sandbox gets no token for an ID of a different sandbox", async () => {
  const inside = (await api("alice", "POST", "/v1/sandboxes/sbx_in/token")).body.token as string;
  expect(inside).toMatch(/^sbt_/);
  // A sandbox with the credentials inside can make a token for a new delegated sandbox.
  expect((await api(inside, "POST", "/v1/sandboxes/sbx_new/token")).status).toBe(201);
  // It cannot make a token for a sandbox that has a record: a cloud sandbox, or a different sandbox.
  const cloudId = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const other = await api(inside, "POST", `/v1/sandboxes/${cloudId}/token`);
  expect(other.status).toBe(403);
  expect(other.body.error.message).toContain("different sandbox");
  expect(JSON.stringify(other.body)).not.toContain("sbt_");
  await api("alice", "PUT", "/v1/sandboxes/sbx_two", { name: "two", backend: "docker", location: "laptop", state: "running" });
  expect((await api(inside, "POST", "/v1/sandboxes/sbx_two/token")).status).toBe(403);
});

test("a fresh token replaces the token in the rules, and revokes the child tokens", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(ref);
  // A child token that an earlier version made (the API does not make it now).
  const child = await oldChild(id);
  expect((await api(child, "GET", "/v1/me")).status).toBe(200);
  // A child token on the forward path: it is not the token of a sandbox with the credentials outside.
  const forward = await forwarded(child, "management.azure.com", "/subscriptions?api-version=1");
  expect(forward.status).toBeGreaterThanOrEqual(400);
  expect(sent).toHaveLength(0);

  const fresh = await api("alice", "POST", `/v1/sandboxes/${id}/token`, { fresh: true });
  expect(fresh.body).toEqual({ token: OUTSIDE_TOKEN, sandboxId: id, credentialsOutside: true, rules: "set" });
  expect(cloud.ruleCalls).toBe(2);
  const two = ruleToken(ref);
  expect(two).not.toBe(one);
  expect(await egress(one)).toBe(401);
  expect(await egress(two)).toBe(200);
  // A program that had the old token could have made the child: it stops too.
  expect((await api(child, "GET", "/v1/me")).status).toBe(401);
  const event = (await store.listAudit(1))[0]!;
  expect(event).toMatchObject({ action: "sandbox.token", detail: { sandboxId: id, outside: true, rules: "set", fresh: true, revoked: 2 } });

  // The delete revokes all.
  expect((await api("alice", "DELETE", `/v1/sandboxes/${id}`)).status).toBe(200);
  for (const token of [one, two, child]) expect(await egress(token)).toBe(401);
});

test("new rules that are not fresh keep the child tokens", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(ref);
  const child = await oldChild(id);
  await service.fetch(new Request(`http://other.test/v1/sandboxes/${id}/token`, { method: "POST", headers: { authorization: "Bearer alice" } }));
  expect(cloud.rules.get(ref)![0]!.headers.authorization!).not.toBe(`Bearer ${one}`);
  // The policy can still send the old ticket for a while (EGRESS_GRACE_MS); then it stops.
  expect(await egress(one)).toBe(200);
  ahead = EGRESS_GRACE_MS;
  expect(await egress(one)).toBe(401);
  // The child moves to the token record of the new ticket.
  expect((await store.getSandboxToken(await hashToken(child)))!.parentHash).toBe((await store.getSandbox("id-alice", id))!.rules!.hash);
});

test("the rules of the credentials outside need an https address of the service", async () => {
  const strict = new ControlPlane({
    store,
    verifier,
    allowedUsers: new Set(["id-alice", "id-bob"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud,
    cloudImage: "sand-base",
    cloudLocation: "testregion",
  });
  const call = (origin: string, path: string, method = "POST", body?: unknown) =>
    strict.fetch(
      new Request(`${origin}${path}`, {
        method,
        headers: { authorization: "Bearer alice", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  const made = (await (await call("https://control.test", "/v1/sandboxes", "POST", { name: "tls" })).json()) as any;
  const id = made.sandbox.sandboxId as string;
  expect((await call("http://control.test", `/v1/sandboxes/${id}/token`)).status).toBe(409);
  expect((await call("https://control.test", `/v1/sandboxes/${id}/token`)).status).toBe(201);
  const rules = cloud.rules.get(await refOf(id))!;
  expect(rules[0]).toMatchObject({ host: "control.test", path: "/gateway/*" });
  expect(rules[0]!.scheme).toBe("https");
  expect(rules[0]!.port).toBeUndefined();
});

test("a different address of the service changes the rules, and the old token stops after the grace", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(ref);
  const answer = await service.fetch(
    new Request(`http://other.test/v1/sandboxes/${id}/token`, { method: "POST", headers: { authorization: "Bearer alice" } }),
  );
  expect(((await answer.json()) as any).rules).toBe("set");
  const rules = cloud.rules.get(ref)!;
  expect(rules[0]!.host).toBe("other.test");
  const two = rules[0]!.headers.authorization!.replace(/^Bearer /, "");
  expect(await egress(one)).toBe(200);
  ahead = EGRESS_GRACE_MS;
  expect(await egress(one)).toBe(401);
  expect(await egress(two)).toBe(200);
});

test("a new placement gets new rules, and the removal of the old placement revokes its token", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli", generation: 1 })).body.sandbox.sandboxId as string;
  const oldRef = await refOf(id);
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(oldRef);

  // A recreate: the CLI removes the placement and makes a new one with the next generation.
  expect((await api("alice", "DELETE", `/v1/sandboxes/${id}/placement`)).body.removed).toBe(true);
  expect(await egress(one)).toBe(401);
  expect((await api("alice", "POST", "/v1/sandboxes", { sandboxId: id, name: "cli", generation: 2 })).status).toBe(201);
  const newRef = await refOf(id);
  expect(newRef).not.toBe(oldRef);
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
  const two = ruleToken(newRef);
  expect(await egress(two)).toBe(200);
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("kept");
});

test("a placement that changes with no removal also gets new rules, and the old token stops", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(await refOf(id));
  // For example a record that a copy of the service changed. The rules record names the old placement.
  const entry = (await store.getSandbox("id-alice", id))!;
  const made = await cloud.create({ sandboxId: id, generation: 2, spec: { name: "cli", backend: "azure", image: "sand-base" } });
  await store.putSandbox({ ...entry, cloud: { ...entry.cloud!, ref: made.ref, generation: 2 } });
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
  const two = ruleToken(made.ref);
  expect(await egress(one)).toBe(401);
  expect(await egress(two)).toBe(200);
});

test("after a revoke, the next token request sets new rules", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(ref);
  // A revoke of the tokens that keeps the record.
  expect(await store.revokeSandbox("id-alice", id, new Date().toISOString())).toBe(1);
  expect(await egress(one)).toBe(401);
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
  expect(await egress(ruleToken(ref))).toBe(200);
});

test("if the rules cannot change, the new token is revoked and the old token stays", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(ref);
  cloud.failRules = true;
  // New rules for a different address of the service.
  const other = await service.fetch(
    new Request(`http://other.test/v1/sandboxes/${id}/token`, { method: "POST", headers: { authorization: "Bearer alice" } }),
  );
  expect(other.status).toBe(502);
  cloud.failRules = false;
  expect(ruleToken(ref)).toBe(one);
  expect(await egress(one)).toBe(200);
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("kept");
});

test("a fresh token stops the old token also if the rules cannot change", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const one = ruleToken(ref);
  cloud.failRules = true;
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`, { fresh: true })).status).toBe(502);
  cloud.failRules = false;
  // The engineer asked for a fresh token because the old token could be known: it stops.
  expect(await egress(one)).toBe(401);
  // The next request sets new rules with a new token.
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("set");
  expect(await egress(ruleToken(ref))).toBe(200);
});

test("the CLI path writes only the placeholder", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "cli" })).body.sandbox.sandboxId as string;
  const ref = await refOf(id);
  const placement: Placement = { backend: "azure", ref, generation: 1 };
  const control: ControlApi = {
    url: "http://control.test",
    logins: async () => [],
    sandboxToken: async (sandboxId, options) => (await api("alice", "POST", `/v1/sandboxes/${sandboxId}/token`, options)).body.token,
    sandboxAccess: async (sandboxId) => {
      const { sandbox } = (await api("alice", "GET", `/v1/sandboxes/${sandboxId}`)).body;
      return { identity: sandbox.identity ?? null, credentialsOutside: sandbox.credentialsOutside === true };
    },
    revokeSandbox: async () => 0,
  };
  const files = {
    putFile: (_name: string, path: string, data: Uint8Array, mode?: number) => cloud.putFile(placement, path, data, mode),
    getFile: (_name: string, path: string) => cloud.getFile(placement, path),
  };
  const link = await connectSandbox(files, control, { id, name: "cli" });
  expect(link.credentialsOutside).toBe(true);
  const token = ruleToken(ref);
  for (const input of cloud.inputs) expect(input).not.toContain(token);
  // The next call keeps the token and the rules.
  expect((await connectSandbox(files, control, { id, name: "cli" })).credentialsOutside).toBe(true);
  expect(ruleToken(ref)).toBe(token);
  expect(cloud.ruleCalls).toBe(1);
  // With fresh: a new token in the rules. The files keep the placeholder.
  await connectSandbox(files, control, { id, name: "cli" }, { fresh: true });
  expect(ruleToken(ref)).not.toBe(token);
  expect(cloud.ruleCalls).toBe(2);
  for (const input of cloud.inputs) expect(input).not.toContain("sbt_");
});

test("a sandbox without a cloud placement has its token in the sandbox", async () => {
  const id = (await api("alice", "POST", "/v1/sandboxes", { name: "moved" })).body.sandbox.sandboxId as string;
  // "sand move" to a computer: the service removes the placement.
  await api("alice", "DELETE", `/v1/sandboxes/${id}/placement`);
  expect((await store.getSandbox("id-alice", id))!.credentialsOutside).toBe(false);
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body.token).toMatch(/^sbt_/);
});

// ---- the Azure identity: the placeholder token and the forward path

/** A cloud sandbox with the identity and its rules. The answer has the sandbox token that the proxy adds. */
async function identitySandbox(): Promise<{ id: string; token: string }> {
  const made = await api("alice", "POST", "/v1/sandboxes", { name: "az", identity: "agent-demo-dev" });
  const id = made.body.sandbox.sandboxId as string;
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  return { id, token: ruleToken(await refOf(id)) };
}

/** A request as the egress proxy sends it after the rewrite rule. */
function forwarded(token: string | null, host: string | null, target: string | null, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (host) headers.set("x-fake-original-host", host);
  if (target) headers.set("x-fake-original-target", target);
  return service.fetch(new Request("http://control.test/azure/forward", { ...init, headers }));
}

test("the rules send the Azure API hosts to the forward path", async () => {
  const { id, token } = await identitySandbox();
  const rules = cloud.rules.get(await refOf(id))!;
  // The five control plane rules come first; the relay rule is the fifth.
  expect(rules[4]).toEqual({ host: "control.test", scheme: "http", path: "/relay/*", headers: { authorization: `Bearer ${token}` } });
  expect(rules.slice(5)).toEqual(
    Object.keys(FORWARD_HOSTS).map((host) => ({
      host,
      headers: { authorization: `Bearer ${token}` },
      forward: { host: "control.test", scheme: "http", path: "/azure/forward" },
    })),
  );
  // A sandbox with no identity gets only the rules for the control plane.
  const plain = (await api("alice", "POST", "/v1/sandboxes", { name: "plain" })).body.sandbox.sandboxId as string;
  await api("alice", "POST", `/v1/sandboxes/${plain}/token`);
  expect(cloud.rules.get(await refOf(plain))).toHaveLength(5);
});

test("the identity endpoint gives a placeholder in the format of a JWT, and does not ask Entra", async () => {
  const { token } = await identitySandbox();
  const answer = await service.fetch(
    new Request("http://control.test/identity/token?api-version=2019-08-01&resource=https://management.core.windows.net/", {
      headers: { "x-identity-header": token },
    }),
  );
  expect(answer.status).toBe(200);
  const body = (await answer.json()) as any;
  expect(entraCalls).toBe(0);
  expect(body.client_id).toBe(AGENT);
  expect(body.token_type).toBe("Bearer");
  const [header, payload, signature] = (body.access_token as string).split(".");
  expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "none", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
  expect(claims).toMatchObject({ tid: TENANT, appid: AGENT, oid: AGENT, aud: "https://management.core.windows.net/" });
  expect(claims.sand_placeholder).toBeString();
  expect(String(claims.exp)).toBe(body.expires_on);
  expect(Buffer.from(signature!, "base64url").toString()).toBe("outside");
  // PyJWT (the Azure CLI) refuses a part that does not encode again to the same text.
  for (const part of [header!, payload!, signature!]) {
    expect(Buffer.from(part, "base64url").toString("base64url")).toBe(part);
  }
  expect(body.access_token).not.toContain("sbt_");
});

test("the forward path adds the agent token and gives back the status, the headers and the body", async () => {
  const { id, token } = await identitySandbox();
  upstream = () =>
    new Response('{"id":"x"}', {
      status: 201,
      headers: { "content-type": "application/json", "x-ms-request-id": "r2", "content-encoding": "identity", connection: "close" },
    });
  const answer = await forwarded(token, "Management.Azure.com:443", "/subscriptions/sub-id/resourcegroups/rg?api-version=2021-04-01", {
    method: "PUT",
    body: '{"location":"region"}',
    headers: {
      "content-type": "application/json",
      "x-identity-header": token,
      "x-api-key": "k",
      "x-forwarded-for": "10.0.0.1",
      "x-envoy-original-path": "/p",
      "x-ms-adc-other": "y",
      connection: "close, x-hop",
      "x-hop": "z",
      "accept-encoding": "gzip",
      "x-ms-client-request-id": "c1",
    },
  });
  expect(answer.status).toBe(201);
  expect(await answer.text()).toBe('{"id":"x"}');
  expect(answer.headers.get("x-ms-request-id")).toBe("r2");
  expect(answer.headers.get("content-encoding")).toBeNull();

  expect(sent).toHaveLength(1);
  const request = sent[0]!;
  expect(request).toMatchObject({
    url: "https://management.azure.com/subscriptions/sub-id/resourcegroups/rg?api-version=2021-04-01",
    method: "PUT",
    body: '{"location":"region"}',
    redirect: "manual",
  });
  expect(request.headers).toEqual({
    authorization: `Bearer real:${AGENT}:https://management.azure.com/`,
    "content-type": "application/json",
    "x-ms-client-request-id": "c1",
  });

  // One audit event for each new token, and one for each write. A read makes no event.
  await forwarded(token, "management.azure.com", "/subscriptions?api-version=2022-12-01");
  await forwarded(token, "management.azure.com", "/subscriptions?api-version=2022-12-01");
  await forwarded(token, "graph.microsoft.com", "/v1.0/me");
  const audit = await store.listAudit(100);
  const tokens = audit.filter((event) => event.action === "identity.token");
  expect(tokens.map((event) => (event.detail as any).resource).sort()).toEqual(["https://graph.microsoft.com/", "https://management.azure.com/"]);
  expect(tokens.every((event) => (event.detail as any).via === "forward")).toBe(true);
  const writes = audit.filter((event) => event.action === "azure.write");
  expect(writes.map((event) => event.detail)).toEqual([
    { sandboxId: id, identity: "agent-demo-dev", method: "PUT", host: "management.azure.com", path: "/subscriptions/sub-id/resourcegroups/rg" },
  ]);
  for (const event of audit) expect(JSON.stringify(event)).not.toContain("real:");
});

test("the forward path refuses what it must not send", async () => {
  const { token } = await identitySandbox();
  const status = async (answer: Promise<Response>) => (await answer).status;
  // No sandbox token, or the token of an engineer.
  expect(await status(forwarded(null, "management.azure.com", "/x"))).toBe(401);
  expect(await status(forwarded("alice", "management.azure.com", "/x"))).toBe(403);
  // No original host or target: the request did not come from the proxy.
  expect(await status(forwarded(token, null, "/x"))).toBe(400);
  expect(await status(forwarded(token, "management.azure.com", null))).toBe(400);
  // A host that is not in the table, and targets that name a different host (SSRF).
  expect(await status(forwarded(token, "evil.example.test", "/x"))).toBe(403);
  expect(await status(forwarded(token, "management.azure.com:8443", "/x"))).toBe(403);
  expect(await status(forwarded(token, "management.azure.com", "//evil.example.test/x"))).toBe(400);
  expect(await status(forwarded(token, "management.azure.com", "https://evil.example.test/x"))).toBe(400);
  expect(await status(forwarded(token, "management.azure.com", "/\\evil.example.test/x"))).toBe(400);
  expect(sent).toHaveLength(0);

  // A sandbox with no identity.
  const plain = (await api("alice", "POST", "/v1/sandboxes", { name: "plain" })).body.sandbox.sandboxId as string;
  await api("alice", "POST", `/v1/sandboxes/${plain}/token`);
  expect(await status(forwarded(ruleToken(await refOf(plain)), "management.azure.com", "/x"))).toBe(403);

  // A sandbox with its token in the sandbox (here: a local record) cannot use the forward path.
  const local = await localSandbox();
  expect(await status(forwarded(local, "management.azure.com", "/x"))).toBe(403);
  expect(sent).toHaveLength(0);
});

/** A sandbox on the computer of the engineer, with the identity. The answer is its sandbox token. */
async function localSandbox(): Promise<string> {
  const record = { name: "local", backend: "docker", location: "laptop", state: "running", identity: "agent-demo-dev" };
  expect((await api("alice", "PUT", "/v1/sandboxes/sbx_local", record)).status).toBe(200);
  const token = (await api("alice", "POST", "/v1/sandboxes/sbx_local/token")).body.token as string;
  expect(token).toMatch(/^sbt_/);
  return token;
}

test("a local sandbox with an identity still gets the real token", async () => {
  const local = await localSandbox();
  const answer = await service.fetch(
    new Request("http://control.test/identity/token?resource=https://management.azure.com/", { headers: { "x-identity-header": local } }),
  );
  expect(((await answer.json()) as any).access_token).toBe(`real:${AGENT}:https://management.azure.com/`);
});

// ---- a local sandbox with the credentials outside: the proxy runs on the computer of the engineer

/** A Docker sandbox with the credentials outside and the identity. */
async function outsideLocal(id = "sbx_out"): Promise<string> {
  const record = { name: "out", backend: "docker", location: "laptop", state: "running", identity: "agent-demo-dev", credentials: "outside" };
  expect((await api("alice", "PUT", `/v1/sandboxes/${id}`, record)).status).toBe(200);
  return id;
}

async function sha(text: string): Promise<string> {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).toString("hex");
}

test("a local sandbox declares the credentials outside when its placement starts, and the mode stays", async () => {
  const id = await outsideLocal();
  const view = (await api("alice", "GET", `/v1/sandboxes/${id}`)).body.sandbox;
  expect(view.credentialsOutside).toBe(true);
  expect(view.credentialsProxy).toBe("local");
  const base = { name: "out", backend: "docker", location: "laptop", state: "stopped" };
  // No value: the mode stays. A different value: 409.
  expect((await api("alice", "PUT", `/v1/sandboxes/${id}`, base)).status).toBe(200);
  expect((await store.getSandbox("id-alice", id))!.credentialsOutside).toBe(true);
  expect((await api("alice", "PUT", `/v1/sandboxes/${id}`, { ...base, credentials: "inside" })).status).toBe(409);
  expect((await api("alice", "PUT", `/v1/sandboxes/${id}`, { ...base, credentials: "bad" })).status).toBe(400);
  // A new placement (a move to a different computer) can set a new mode.
  expect((await api("alice", "PUT", `/v1/sandboxes/${id}`, { ...base, location: "other", credentials: "inside" })).status).toBe(200);
  expect((await store.getSandbox("id-alice", id))!.credentialsOutside).toBe(false);
  // A record of the cloud backend cannot declare it.
  expect((await api("alice", "PUT", "/v1/sandboxes/sbx_c", { ...base, backend: "azure", credentials: "outside" })).status).toBe(409);
});

test("an old CLI gets no token for a local sandbox with the credentials outside", async () => {
  const id = await outsideLocal();
  const answer = await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  expect(answer.status).toBe(409);
  expect(JSON.stringify(answer.body)).not.toContain("sbt_");
  expect((await store.getSandbox("id-alice", id))!.rules ?? null).toBeNull();
});

test("the local proxy gets the real token and the rules, and keeps them while they are valid", async () => {
  const id = await outsideLocal();
  const first = (await api("alice", "POST", `/v1/sandboxes/${id}/token`, { proxy: "local", held: null })).body;
  expect(first.rules).toBe("local");
  expect(first.token).toMatch(/^sbt_/);
  expect(first.forwardHeaders).toEqual({ host: "x-sand-original-host", target: "x-sand-original-target" });
  expect(JSON.stringify(first.requestRules)).toContain(first.token);
  // The same token in the proxy: the rules stay.
  const kept = (await api("alice", "POST", `/v1/sandboxes/${id}/token`, { proxy: "local", held: await sha(first.token) })).body;
  expect(kept).toMatchObject({ rules: "kept", token: OUTSIDE_TOKEN });
  // A different token in the proxy, or fresh: a new token, and the old token stops.
  const other = (await api("alice", "POST", `/v1/sandboxes/${id}/token`, { proxy: "local", held: "0".repeat(64) })).body;
  expect(other.rules).toBe("local");
  expect(other.token).not.toBe(first.token);
  expect((await store.getSandboxToken(await hashToken(first.token)))!.revokedAt).not.toBeNull();
  const fresh = (await api("alice", "POST", `/v1/sandboxes/${id}/token`, { proxy: "local", held: await sha(other.token), fresh: true })).body;
  expect(fresh.rules).toBe("local");
  expect(fresh.token).not.toBe(other.token);
  // A hash that is not valid counts as no token: the proxy gets new rules.
  expect((await api("alice", "POST", `/v1/sandboxes/${id}/token`, { proxy: "local", held: "x" })).body.rules).toBe("local");
});

test("a local sandbox with the credentials outside gets the placeholder and the forward path", async () => {
  const id = await outsideLocal();
  const { token } = (await api("alice", "POST", `/v1/sandboxes/${id}/token`, { proxy: "local", held: null })).body;
  const identity = await service.fetch(
    new Request("http://control.test/identity/token?resource=https://management.azure.com/", { headers: { "x-identity-header": token } }),
  );
  expect(((await identity.json()) as any).access_token).not.toContain("real:");
  const forward = (headers: Record<string, string>) =>
    service.fetch(new Request("http://control.test/azure/forward", { headers: { authorization: `Bearer ${token}`, ...headers } }));
  // The headers of the cloud backend are not the headers of the local proxy.
  expect((await forward({ "x-fake-original-host": "management.azure.com", "x-fake-original-target": "/x" })).status).toBe(400);
  expect((await forward({ "x-sand-original-host": "evil.example.test", "x-sand-original-target": "/x" })).status).toBe(403);
  const answer = await forward({ "x-sand-original-host": "management.azure.com", "x-sand-original-target": "/subscriptions?api-version=1" });
  expect(answer.status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe("https://management.azure.com/subscriptions?api-version=1");
  expect(sent[0]!.headers.authorization).toBe(`Bearer real:${AGENT}:https://management.azure.com/`);
});

test("connectSandbox puts the token in the local proxy and only the placeholder in the sandbox", async () => {
  const id = await outsideLocal();
  const files = new Map<string, string>();
  let held: string | null = null;
  let sets = 0;
  const control: ControlApi = {
    url: "http://control.test",
    logins: async () => [],
    sandboxToken: async () => {
      throw new Error("the local path must not ask for a token");
    },
    sandboxAccess: async (sandboxId) => {
      const { sandbox } = (await api("alice", "GET", `/v1/sandboxes/${sandboxId}`)).body;
      return { identity: sandbox.identity ?? null, credentialsOutside: sandbox.credentialsOutside === true, proxy: sandbox.credentialsProxy };
    },
    sandboxRules: async (sandboxId, options) => (await api("alice", "POST", `/v1/sandboxes/${sandboxId}/token`, { proxy: "local", ...options })).body,
    revokeSandbox: async () => 0,
  };
  const sandboxFiles = {
    putFile: async (_name: string, path: string, data: Uint8Array) => void files.set(path, new TextDecoder().decode(data)),
    getFile: async (_name: string, path: string) => {
      const text = files.get(path);
      if (text === undefined) throw new SandError("not_found", "no file");
      return new TextEncoder().encode(text);
    },
  };
  let controlOfRules = "";
  const proxy = {
    url: "http://sand-proxy:3128",
    held: async () => held,
    setRules: async (rules: { headers?: Record<string, string> }[], control: string) => {
      sets += 1;
      controlOfRules = control;
      held = (rules[0]!.headers!.authorization ?? "").replace(/^Bearer /, "");
    },
  };
  const link = await connectSandbox(sandboxFiles, control, { id, name: "out" }, { proxy, outside: true });
  expect(link.credentialsOutside).toBe(true);
  expect(held ?? "").toMatch(/^sbt_/);
  // The files point at the proxy by its network name. The proxy gets the address of the control plane.
  expect(files.get(TOKEN_PATH)).toBe(`http://sand-proxy:3128\n${OUTSIDE_TOKEN}\n`);
  expect(controlOfRules).toBe("http://control.test");
  expect(files.get(CLAUDE_ENV_PATH)).toContain("ANTHROPIC_BASE_URL='http://sand-proxy:3128/gateway'");
  expect(files.get(AZURE_ENV_PATH)).toContain("IDENTITY_ENDPOINT='http://sand-proxy:3128/identity/token'");
  expect(files.get(GIT_CONFIG_PATH)).toContain('[credential "http://sand-proxy:3128/git"]');
  for (const text of files.values()) expect(text).not.toContain("control.test");
  for (const text of files.values()) expect(text).not.toContain("sbt_");
  // The next call keeps the rules. With fresh: new rules.
  await connectSandbox(sandboxFiles, control, { id, name: "out" }, { proxy, outside: true });
  expect(sets).toBe(1);
  await connectSandbox(sandboxFiles, control, { id, name: "out" }, { proxy, outside: true, fresh: true });
  expect(sets).toBe(2);
  for (const text of files.values()) expect(text).not.toContain("sbt_");

  // An old control plane does not keep the credentials outside: the call fails and writes no token.
  files.clear();
  const old: ControlApi = {
    ...control,
    sandboxToken: async () => "sbt_old",
    sandboxAccess: async () => ({ identity: null, credentialsOutside: false }),
    sandboxRules: undefined,
  };
  await expect(connectSandbox(sandboxFiles, old, { id, name: "out" }, { proxy, outside: true })).rejects.toThrow("0.5.0");
  expect(files.size).toBe(0);
});

test("a move from the cloud to a computer keeps the credentials outside, and the removal of the cloud copy keeps the local rules", async () => {
  const made = await api("alice", "POST", "/v1/sandboxes", { name: "mv", identity: "agent-demo-dev" });
  const id = made.body.sandbox.sandboxId as string;
  await api("alice", "POST", `/v1/sandboxes/${id}/token`);
  const cloudToken = ruleToken(await refOf(id));
  // "sand move" to docker: the CLI registers the local placement with the credentials outside.
  const record = { name: "mv", backend: "docker", location: "laptop", state: "running", credentials: "outside" };
  expect((await api("alice", "PUT", `/v1/sandboxes/${id}`, record)).status).toBe(200);
  expect((await api("alice", "GET", `/v1/sandboxes/${id}`)).body.sandbox.credentialsProxy).toBe("local");
  const local = (await api("alice", "POST", `/v1/sandboxes/${id}/token`, { proxy: "local", held: null })).body;
  expect(local.rules).toBe("local");
  // The token of the cloud rules stopped.
  expect(await egress(cloudToken)).toBe(401);
  // The CLI removes the cloud copy (the rollback copy) later.
  expect((await api("alice", "DELETE", `/v1/sandboxes/${id}/placement`)).status).toBeLessThan(300);
  const entry = (await store.getSandbox("id-alice", id))!;
  expect(entry.credentialsOutside).toBe(true);
  expect(entry.rules?.hash).toBe(await hashToken(local.token));
  expect((await store.getSandboxToken(await hashToken(local.token)))!.revokedAt).toBeNull();
});

test("the CLI refuses the credentials outside with a control plane address that is not https", () => {
  expect(() => needHttpsControl("http://control.test")).toThrow("https");
  expect(() => needHttpsControl("not a url")).toThrow("https");
  expect(() => needHttpsControl("https://control.test")).not.toThrow();
});

test("the Azure egress rule gets the path and the methods, and refuses a port that it cannot match", async () => {
  const { toAzureRule } = await import("../src/backends/azure.ts");
  expect(toAzureRule({ host: "c.test", path: "/identity/token", methods: ["GET"], headers: { "x-identity-header": "t" } }, 2)).toEqual({
    name: "sand-3",
    match: { host: "c.test", path: "/identity/token", methods: ["GET"] },
    action: { type: "Transform", headers: [{ operation: "Set", name: "x-identity-header", value: "t" }] },
  });
  expect(toAzureRule({ host: "c.test", port: 443, path: "/gateway/*", headers: {} }, 0).match).toEqual({ host: "c.test", path: "/gateway/*" });
  expect(() => toAzureRule({ host: "c.test", port: 8443, headers: {} }, 0)).toThrow("port");
});
