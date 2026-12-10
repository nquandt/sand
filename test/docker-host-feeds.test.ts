import { beforeEach, describe, expect, test } from "bun:test";
import type { RequestRule } from "../src/contract/backend.ts";
import { parseAgentSettings } from "../src/control/agents.ts";
import { AzureDevOpsHost } from "../src/control/azure-devops.ts";
import { dockerHostSettings } from "../src/control/docker-host.ts";
import type { FeedTokens } from "../src/control/feed-tokens.ts";
import { parseFeedCatalog } from "../src/control/feeds.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore, type SandboxEntry } from "../src/control/store.ts";
import { DockerCloud } from "./fake-docker-hosts.ts";

/**
 * The feed rules of the Docker host of a cloud sandbox (docs/package-feeds.md, "The Docker host"): the Docker host gets
 * the effective feed set of its agent sandbox (routes, refusal routes, allow hosts), with a sealed ticket in place of
 * the sandbox token, and its requests come to /feeds/forward/docker-host. The audit rows name the agent sandbox.
 */

const MI = "00000000-0000-0000-0000-0000000000f1";
const AGENT = "agent:agent-demo-dev";
const ADO_ACCESS = "ado-access-of-alice";
const PEM = "-----BEGIN CERTIFICATE-----\nMIIBplatform\n-----END CERTIFICATE-----";

const CATALOG = {
  work: { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/internal/nuget/v3/index.json", credential: { person: "azure-devops" } },
  "agent-feed": { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/agents/nuget/v3/index.json", credential: { agent: { managedIdentity: MI } } },
  "shared-feed": { kind: "npm", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/shared/npm/registry/", credential: { shared: { secret: "feed-shared" } } },
  nuget: { kind: "nuget", url: "https://api.nuget.org/v3/index.json", public: true, default: true },
};

const RELAY_ENV = {
  SAND_DOCKER_TUNNEL: "relay",
  SAND_DOCKER_RELAY_URL: "http://10.40.0.4",
  SAND_DOCKER_RELAY_ADDRESSES: "10.40.0.4",
  SAND_DOCKER_RELAY_TOKEN: "relay-token-for-tests",
};

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: "id-alice", tenant: "t", login: "alice@example.test" };
  },
};

const feedTokens: FeedTokens = {
  async managedIdentity(clientId) {
    return `mi-token-of-${clientId}`;
  },
  async secret(name) {
    return `value-of-${name}`;
  },
};

let cloud: DockerCloud;
let store: SqliteStore;
let service: ControlPlane;
let sealer: AesSealer;
let seen: { url: string; method: string; authorization: string | null }[];

async function makeService(options: { catalog?: object; relay?: boolean } = {}) {
  cloud = new DockerCloud(() => {
    throw new Error("no dial in these tests");
  }, { requestRules: true });
  store = new SqliteStore();
  sealer = await AesSealer.fromBase64(AesSealer.newKey());
  service = new ControlPlane({
    store, sessions: await sqliteSessionStore(), verifier, allowedUsers: new Set(["id-alice"]), sealer, providers: [],
    cloud, cloudImage: "sand-base", cloudLocation: "testregion", plainRules: true,
    dockerHosts: dockerHostSettings(options.relay ? RELAY_ENV : {}),
    feeds: parseFeedCatalog(JSON.stringify(options.catalog ?? CATALOG)),
    feedTokens,
    gitHosts: [new AzureDevOpsHost({ tenantId: "t", clientId: "c", assertion: async () => "unused", organizations: ["contoso"] })],
    agents: {
      settings: parseAgentSettings(JSON.stringify({
        blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
        identities: [{ name: "agent-demo-dev", blueprint: "dev", clientId: "00000000-0000-0000-0000-0000000000a1", users: ["*"], local: true, feeds: ["agent-feed"] }],
      }))!,
      tenantId: "00000000-0000-0000-0000-000000000001",
      tokens: { async token() { throw new Error("no Entra in this test"); } },
    },
    forwardFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({ url: String(input), method: init!.method!, authorization: new Headers(init?.headers).get("authorization") });
      return Response.json({ ok: true });
    }) as typeof fetch,
  } as ConstructorParameters<typeof ControlPlane>[0]);
  await store.putCredential({
    userId: "id-alice", provider: "azure-devops",
    sealed: await sealer.seal(JSON.stringify({ access: ADO_ACCESS, refresh: "refresh-x", expires: 4_102_444_800_000, via: "obo" }), "id-alice/azure-devops"),
    status: "ok", refreshAt: null, lastError: null, updatedAt: new Date().toISOString(),
  });
}

beforeEach(async () => {
  seen = [];
  await makeService();
});

async function api(method: string, path: string, body?: unknown, token = "alice") {
  const answer = await service.fetch(new Request(`http://control.test${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: answer.status, body: (await answer.json().catch(() => null)) as any };
}

/** A person's cloud sandbox with its rules set. */
async function personSandbox(egress?: { mode: string; allowHosts: string[] }) {
  const made = await api("POST", "/v1/sandboxes", { name: "web", ...(egress ? { spec: { egress } } : {}) });
  expect(made.status).toBe(201);
  const id = made.body.sandbox.sandboxId as string;
  expect((await api("POST", `/v1/sandboxes/${id}/token`)).status).toBe(201);
  return (await store.getSandbox("id-alice", id))!;
}

/** The Docker host of a sandbox, made through the manager (the first Docker request does the same). */
async function dockerHost(entry: SandboxEntry): Promise<string> {
  return (await service.dockerHosts!.ensure(entry)).ref;
}

/** The feed rules of a rule list: host, path and the forward path. */
const feedPart = (rules: RequestRule[] | undefined) =>
  (rules ?? []).filter((rule) => rule.forward?.path.startsWith("/feeds/")).map((rule) => ({ host: rule.host, path: rule.path, forward: rule.forward!.path }));

/** The ticket in the feed rules of a Docker host. */
const ticketOf = (ref: string) => cloud.rules.get(ref)!.find((rule) => rule.forward?.path === "/feeds/forward/docker-host")!.headers.authorization!.replace(/^Bearer /, "");

/** A request as the egress proxy of the Docker host sends it after a feed rule. */
function fromHost(ticket: string, target: string, method = "GET") {
  return service.fetch(new Request("http://control.test/feeds/forward/docker-host", {
    method, headers: { authorization: `Bearer ${ticket}`, "x-fake-original-host": "pkgs.dev.azure.com", "x-fake-original-target": target },
  }));
}

const audits = async (action: string) => (await store.listAudit(100)).filter((event) => event.action === action);

describe("the rules of the Docker host", () => {
  test("a person's sandbox: the Docker host gets the same feed routes, refusal routes and allow hosts, with no sandbox token", async () => {
    const entry = await personSandbox();
    const ref = await dockerHost(entry);
    const agentRules = cloud.rules.get(entry.cloud!.ref)!;
    const hostRules = cloud.rules.get(ref)!;
    const same = feedPart(agentRules).map((rule) => ({ ...rule, forward: "/feeds/forward/docker-host" }));
    expect(same.map((rule) => rule.path)).toEqual([
      "/contoso/build/_packaging/internal/nuget/*",
      "/contoso/build/_packaging/shared/npm/*",
      "/contoso/build/_packaging/agents/nuget/*",
    ]);
    expect(feedPart(hostRules)).toEqual(same);
    // Only the feed rules: no rule of the control plane paths, and never the sandbox token.
    expect(hostRules.length).toBe(same.length);
    const token = agentRules[0]!.headers.authorization!;
    expect(JSON.stringify(hostRules)).not.toContain(token.replace(/^Bearer /, ""));
    expect(cloud.allowHosts.get(ref)).toEqual(cloud.allowHosts.get(entry.cloud!.ref)!);
    expect(cloud.allowHosts.get(ref)).toContain("*.blob.core.windows.net");
    expect(cloud.allowHosts.get(ref)).toContain("api.nuget.org");
  });

  test("an agent sandbox: the feeds of its identity, the other feeds as refusal routes", async () => {
    const entry = await agentSandbox();
    const ref = await dockerHost(entry);
    expect(feedPart(cloud.rules.get(ref))).toEqual([
      { host: "pkgs.dev.azure.com", path: "/contoso/build/_packaging/agents/nuget/*", forward: "/feeds/forward/docker-host" },
      { host: "pkgs.dev.azure.com", path: "/contoso/build/_packaging/internal/nuget/*", forward: "/feeds/forward/docker-host" },
      { host: "pkgs.dev.azure.com", path: "/contoso/build/_packaging/shared/npm/*", forward: "/feeds/forward/docker-host" },
    ]);
    const answer = await fromHost(ticketOf(ref), "/contoso/build/_packaging/agents/nuget/v3/index.json");
    expect(answer.status).toBe(200);
    expect(seen.map((item) => item.authorization)).toEqual([`Bearer mi-token-of-${MI}`]);
  });

  test("no feed in the catalog: the Docker host gets no rules", async () => {
    await makeService({ catalog: {} });
    const entry = await personSandbox();
    const ref = await dockerHost(entry);
    expect(cloud.rules.has(ref)).toBe(false);
  });

  test("the rules are set once; a change of the feed set sets them again; a new Docker host gets its own", async () => {
    const entry = await personSandbox();
    const ref = await dockerHost(entry);
    let sets = 0;
    const setRules = cloud.requestRules!.setRules;
    cloud.requestRules!.setRules = async (placement, rules, allowHosts) => {
      if (placement.ref.startsWith("dh-")) sets += 1;
      return setRules(placement, rules, allowHosts);
    };
    const ready = (service as unknown as { dockerHostReady(e: SandboxEntry, p: { backend: "azure"; ref: string; generation: number }): Promise<void> }).dockerHostReady.bind(service);
    const placement = { backend: "azure" as const, ref, generation: 0 };
    const current = async () => (await store.getSandbox("id-alice", entry.sandboxId))!;
    await ready(await current(), placement);
    expect(sets).toBe(0);
    // The policy of the session narrows the set: the rules change at the next ready.
    (service as unknown as { feedsOf: (e: SandboxEntry) => Promise<unknown> }).feedsOf = async () => ({ feeds: [], leftOut: [], policy: [] });
    await ready(await current(), placement);
    expect(sets).toBe(1);
    expect(feedPart(cloud.rules.get(ref)).map((rule) => rule.path)).toEqual([
      "/contoso/build/_packaging/internal/nuget/*",
      "/contoso/build/_packaging/agents/nuget/*",
      "/contoso/build/_packaging/shared/npm/*",
    ]);
  });

  test("relay mode: the relay rules and the feed rules are both in the rules of the Docker host", async () => {
    await makeService({ relay: true });
    const entry = await personSandbox();
    const token = cloud.rules.get(entry.cloud!.ref)!.find((rule) => rule.path === "/docker/*")!.headers.authorization!.replace(/^Bearer /, "");
    const answer = await api("POST", "/docker/v1/connect", { endpoint: "ab".repeat(32) }, token);
    expect(answer.body.mode).toBe("relay");
    const ref = (await store.getSandbox("id-alice", entry.sandboxId))!.cloud!.dockerHost!.ref;
    const rules = cloud.rules.get(ref)!;
    expect(rules.some((rule) => rule.path === "/relay*")).toBe(true);
    expect(feedPart(rules).length).toBe(3);
  });
});

describe("/feeds/forward/docker-host", () => {
  test("the credential of the owner, the method rule (405) and the refusal route (403); the audit names the sandbox and the Docker host", async () => {
    const entry = await personSandbox();
    const ref = await dockerHost(entry);
    const ticket = ticketOf(ref);
    const ok = await fromHost(ticket, "/contoso/build/_packaging/internal/nuget/v3/index.json");
    expect(ok.status).toBe(200);
    expect(seen).toEqual([{ url: "https://pkgs.dev.azure.com/contoso/build/_packaging/internal/nuget/v3/index.json", method: "GET", authorization: `Bearer ${ADO_ACCESS}` }]);

    const put = await fromHost(ticket, "/contoso/build/_packaging/internal/nuget/v2/package", "PUT");
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("GET, HEAD");
    const refused = await fromHost(ticket, "/contoso/build/_packaging/agents/nuget/v3/index.json");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('sand: This sandbox does not get the package feed "agent-feed"');
    expect(seen.length).toBe(1);

    // The newest row first.
    const rows = await audits("feed.refused");
    expect(rows.map((row) => [row.actor, (row.detail as any).sandboxId, (row.detail as any).from, (row.detail as any).dockerHost, (row.detail as any).reason])).toEqual([
      [`sandbox:${entry.sandboxId}`, entry.sandboxId, "docker-host", ref, "not in the feeds of the sandbox"],
      [`sandbox:${entry.sandboxId}`, entry.sandboxId, "docker-host", ref, "method"],
    ]);
    // The same refusal from the agent sandbox has its own row (no "from").
    const token = cloud.rules.get(entry.cloud!.ref)![0]!.headers.authorization!.replace(/^Bearer /, "");
    const own = await service.fetch(new Request("http://control.test/feeds/forward", {
      headers: { authorization: `Bearer ${token}`, "x-fake-original-host": "pkgs.dev.azure.com", "x-fake-original-target": "/contoso/build/_packaging/agents/nuget/v3/index.json" },
    }));
    expect(own.status).toBe(403);
    const after = await audits("feed.refused");
    expect(after.length).toBe(3);
    expect((after.find((row) => !(row.detail as any).from)!.detail as any).sandboxId).toBe(entry.sandboxId);
  });

  test("only a ticket of the current Docker host of a sandbox with valid rules", async () => {
    const entry = await personSandbox();
    const ref = await dockerHost(entry);
    const ticket = ticketOf(ref);
    const target = "/contoso/build/_packaging/internal/nuget/v3/index.json";
    // Not a ticket: the sandbox token is no ticket, and the ticket is no sandbox token.
    const token = cloud.rules.get(entry.cloud!.ref)![0]!.headers.authorization!.replace(/^Bearer /, "");
    expect((await fromHost(token, target)).status).toBe(401);
    expect((await fromHost("v1.x.y", target)).status).toBe(401);
    expect((await api("GET", "/v1/me", undefined, ticket)).status).toBe(401);
    const onAgentPath = await service.fetch(new Request("http://control.test/feeds/forward", {
      headers: { authorization: `Bearer ${ticket}`, "x-fake-original-host": "pkgs.dev.azure.com", "x-fake-original-target": target },
    }));
    expect(onAgentPath.status).toBe(401);
    // A ticket sealed for another context.
    const other = await sealer.seal(JSON.stringify({ u: "id-alice", s: entry.sandboxId, r: ref }), "release");
    expect((await fromHost(other, target)).status).toBe(401);
    // A Docker host that is not the current one.
    const record = (await store.getSandbox("id-alice", entry.sandboxId))!;
    await store.putSandbox({ ...record, cloud: { ...record.cloud!, dockerHost: { ref: "dh-other", createdAt: new Date().toISOString() } } });
    expect((await fromHost(ticket, target)).status).toBe(403);
    await store.putSandbox(record);
    expect((await fromHost(ticket, target)).status).toBe(200);
    // A revoke of the token of the sandbox stops its Docker host too.
    await store.replaceSandboxToken(record.rules!.hash, null, new Date().toISOString());
    expect((await fromHost(ticket, target)).status).toBe(403);
    expect(seen.length).toBe(1);
  });
});

describe("the authority of the Docker host", () => {
  test("after new feed rules, the agent sandbox checks the platform authority of the Docker host", async () => {
    cloud.hostCa = PEM;
    const entry = await personSandbox();
    await dockerHost(entry);
    expect(cloud.caChecks).toEqual([{ ref: entry.cloud!.ref, pem: PEM }]);
  });

  test("no authority in the Docker host, or no feed rules: no check", async () => {
    const entry = await personSandbox();
    await dockerHost(entry);
    expect(cloud.caChecks).toEqual([]);
    await makeService({ catalog: {} });
    cloud.hostCa = PEM;
    await dockerHost(await personSandbox());
    expect(cloud.caChecks).toEqual([]);
  });
});

/** A cloud sandbox of the agent owner (made from a sandbox of alice), with a valid token in its rules record. */
async function agentSandbox(): Promise<SandboxEntry> {
  const made = await api("POST", "/v1/sandboxes", { name: "agent-work" });
  const entry = (await store.getSandbox("id-alice", made.body.sandbox.sandboxId))!;
  await store.upsertUser({ id: AGENT, tenant: "t", login: AGENT });
  (service as unknown as { isAllowedUser(id: string): Promise<boolean> }).isAllowedUser = async (id) => id === AGENT || id === "id-alice";
  await store.putSandbox({ ...entry, userId: AGENT, identity: "agent-demo-dev", credentialsOutside: true });
  const hash = await hashToken("sbt_agent-sandbox-token");
  await store.putSandboxToken({ hash, userId: AGENT, sandboxId: entry.sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
  await store.setSandboxRules(AGENT, entry.sandboxId, { hash, ref: entry.cloud!.ref, generation: entry.cloud!.generation, shape: "x" });
  return (await store.getSandbox(AGENT, entry.sandboxId))!;
}
