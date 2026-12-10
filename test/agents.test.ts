import { beforeEach, describe, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { EntraAgentTokens, parseAgentSettings, resourceScope, type AgentSettings } from "../src/control/agents.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

/**
 * Agent identities (docs/agent-identity.md). Entra is a fake here: it checks
 * the two requests of the token flow and gives tokens that name their identity.
 */

const TENANT = "11111111-1111-1111-1111-111111111111";
const BLUEPRINT_DEV = "d0000000-0000-0000-0000-00000000000d";
const BLUEPRINT_PROD = "e0000000-0000-0000-0000-00000000000e";
const AGENT_DEV = "a0000000-0000-0000-0000-0000000000d1";
const AGENT_PROD = "a0000000-0000-0000-0000-0000000000e1";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const BOB = "bbbbbbbb-0000-0000-0000-000000000002";

const SETTINGS = JSON.stringify({
  blueprints: { dev: BLUEPRINT_DEV, prod: BLUEPRINT_PROD },
  identities: [
    { name: "agent-team-dev", blueprint: "dev", clientId: AGENT_DEV, users: ["*"], local: true },
    { name: "agent-team-prod", blueprint: "prod", clientId: AGENT_PROD, users: [ALICE] },
  ],
});

/** The token endpoint of Entra. It refuses an agent identity that is not of the blueprint, as Entra does. */
class FakeEntra {
  requests: Record<string, string>[] = [];
  refuse: string | null = null;
  private count = 0;

  readonly fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    expect(String(input)).toBe(`https://entra.test/${TENANT}/oauth2/v2.0/token`);
    const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
    this.requests.push(form);
    const error = (description: string) => Response.json({ error: "invalid_client", error_description: description }, { status: 401 });
    if (this.refuse) return error(this.refuse);
    if (form.grant_type !== "client_credentials" || !form.client_assertion_type?.endsWith(":jwt-bearer")) return error("bad form");
    this.count += 1;
    if (form.fmi_path) {
      const pairs: Record<string, string> = { [BLUEPRINT_DEV]: AGENT_DEV, [BLUEPRINT_PROD]: AGENT_PROD };
      if (form.client_assertion !== "managed-identity-token" || form.scope !== "api://AzureADTokenExchange/.default") return error("bad step 1");
      if (pairs[form.client_id!] !== form.fmi_path) return error("AADSTS7002134: the identity is not of this blueprint\nTrace ID: 1");
      return Response.json({ access_token: `t1:${form.fmi_path}:${this.count}`, expires_in: 3600 });
    }
    if (!form.client_assertion?.startsWith(`t1:${form.client_id}:`)) return error("bad step 2");
    return Response.json({ access_token: `access:${form.client_id}:${form.scope}:${this.count}`, expires_in: 3600 });
  }) as typeof fetch;
}

describe("the settings", () => {
  test("the format", () => {
    const settings = parseAgentSettings(SETTINGS);
    expect(settings.blueprints).toEqual({ dev: BLUEPRINT_DEV, prod: BLUEPRINT_PROD });
    // "local" is false if the settings do not give it.
    expect(settings.identities.map((identity) => [identity.name, identity.local])).toEqual([
      ["agent-team-dev", true],
      ["agent-team-prod", false],
    ]);
  });

  test("errors", () => {
    const one = { name: "a", blueprint: "dev", clientId: AGENT_DEV, users: ["*"] };
    const parse = (identities: unknown[]) => () => parseAgentSettings(JSON.stringify({ blueprints: { dev: BLUEPRINT_DEV }, identities }));
    expect(() => parseAgentSettings("{")).toThrow("not JSON");
    expect(parse([{ ...one, blueprint: "test" }])).toThrow("unknown blueprint");
    expect(parse([{ ...one, clientId: "x" }])).toThrow("client ID");
    expect(parse([{ ...one, users: ["alice"] }])).toThrow("object IDs");
    expect(parse([{ ...one, users: "*" }])).toThrow("object IDs");
    expect(parse([one, one])).toThrow("two identities");
    expect(parse([{ ...one, local: "yes" }])).toThrow('"local"');
  });

  test("the scope of a resource", () => {
    expect(resourceScope("https://management.core.windows.net/")).toBe("https://management.core.windows.net/.default");
    expect(resourceScope("https://graph.microsoft.com")).toBe("https://graph.microsoft.com/.default");
    expect(resourceScope("api://some-app")).toBe("api://some-app/.default");
    expect(resourceScope("")).toBeNull();
    expect(resourceScope("https://x.test/ offline_access")).toBeNull();
  });
});

describe("the token flow", () => {
  let entra: FakeEntra;
  let clock: Date;
  let tokens: EntraAgentTokens;
  let settings: AgentSettings;

  beforeEach(() => {
    entra = new FakeEntra();
    clock = new Date("2026-01-01T00:00:00Z");
    settings = parseAgentSettings(SETTINGS);
    tokens = new EntraAgentTokens({
      tenantId: TENANT,
      blueprints: settings.blueprints,
      assertion: async () => "managed-identity-token",
      authority: "https://entra.test/",
      fetch: entra.fetch,
      now: () => clock,
    });
  });

  test("two requests, then the memory", async () => {
    const dev = settings.identities[0]!;
    const token = await tokens.token(dev, "https://management.azure.com/");
    expect(token.accessToken).toBe(`access:${AGENT_DEV}:https://management.azure.com/.default:2`);
    expect(token.expiresOn).toBe(clock.getTime() / 1000 + 3600);
    expect(entra.requests.map((form) => form.client_id)).toEqual([BLUEPRINT_DEV, AGENT_DEV]);

    // The same resource: no request. A different resource: only the second request.
    expect(await tokens.token(dev, "https://management.azure.com")).toEqual(token);
    await tokens.token(dev, "https://graph.microsoft.com");
    expect(entra.requests).toHaveLength(3);
    // Requests at the same time make one flow.
    const prod = settings.identities[1]!;
    await Promise.all([tokens.token(prod, "https://vault.azure.net"), tokens.token(prod, "https://vault.azure.net")]);
    expect(entra.requests).toHaveLength(5);

    // Less than 10 minutes before the end: a new token.
    clock = new Date(clock.getTime() + 51 * 60_000);
    const next = await tokens.token(dev, "https://management.azure.com");
    expect(next.accessToken).not.toBe(token.accessToken);
    expect(entra.requests).toHaveLength(7);
  });

  test("a refusal of Entra is an error with the first line of the cause, and it is not kept", async () => {
    const dev = settings.identities[0]!;
    // The identity is not of this blueprint.
    await expect(tokens.token({ ...dev, blueprint: "prod" }, "https://management.azure.com")).rejects.toThrow(
      /^Entra refused the token request: AADSTS7002134: the identity is not of this blueprint$/,
    );
    expect((await tokens.token(dev, "https://management.azure.com")).accessToken).toContain(AGENT_DEV);
  });
});

describe("the service", () => {
  const verifier: UserVerifier = {
    async verify(token) {
      const id = { alice: ALICE, bob: BOB }[token];
      if (!id) throw new IdentityError("the token is not valid");
      return { id, tenant: TENANT, login: `${token}@example.test` };
    },
  };
  let entra: FakeEntra;
  let store: SqliteStore;
  let service: ControlPlane;
  let clock: Date;

  beforeEach(async () => {
    entra = new FakeEntra();
    store = new SqliteStore();
    clock = new Date("2026-01-01T00:00:00Z");
    const settings = parseAgentSettings(SETTINGS);
    service = new ControlPlane({
      store,
      verifier,
      allowedUsers: new Set([ALICE, BOB]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      cloud: new FakeBackend({ kind: "azure" }),
      agents: {
        tenantId: TENANT,
        settings,
        tokens: new EntraAgentTokens({
          tenantId: TENANT,
          blueprints: settings.blueprints,
          assertion: async () => "managed-identity-token",
          authority: "https://entra.test",
          fetch: entra.fetch,
          now: () => clock,
        }),
      },
      now: () => clock,
    });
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

  /** The request that the Azure CLI and the Azure SDKs send. */
  async function identityToken(sandboxToken: string, query = "resource=https://management.azure.com/") {
    const answer = await service.fetch(
      new Request(`http://control.test/identity/token?api-version=2019-08-01&${query}`, {
        headers: { "x-identity-header": sandboxToken },
      }),
    );
    return { status: answer.status, body: (await answer.json()) as any };
  }

  const LOCAL = { name: "one", backend: "docker", location: "laptop", state: "running" };
  const sandboxToken = async (user: string, id: string) => (await api(user, "POST", `/v1/sandboxes/${id}/token`)).body.token as string;
  const actions = async () => (await store.listAudit(100)).map((entry) => entry.action);

  test("an engineer sees only the identities that the settings permit", async () => {
    const names = async (user: string) => (await api(user, "GET", "/v1/identities")).body.identities.map((i: any) => i.name);
    expect(await names("alice")).toEqual(["agent-team-dev", "agent-team-prod"]);
    expect(await names("bob")).toEqual(["agent-team-dev"]);
    expect((await api("alice", "GET", "/v1/identities")).body.identities[0]).toEqual({
      name: "agent-team-dev", blueprint: "dev", clientId: AGENT_DEV, local: true,
    });
  });

  test("a local sandbox uses an identity that permits local use", async () => {
    // No identity by default (requirement ID-6), and a sandbox that exists gets none later.
    await api("alice", "PUT", "/v1/sandboxes/sbx_0", LOCAL);
    expect((await identityToken(await sandboxToken("alice", "sbx_0"))).body.error.code).toBe("no_identity");
    expect((await api("alice", "PUT", "/v1/sandboxes/sbx_0", { identity: "agent-team-dev" })).status).toBe(409);

    const bound = await api("alice", "PUT", "/v1/sandboxes/sbx_1", { ...LOCAL, identity: "agent-team-dev" });
    expect(bound.body.sandbox.identity).toBe("agent-team-dev");
    const token = await sandboxToken("alice", "sbx_1");
    const answer = await identityToken(token);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      access_token: `access:${AGENT_DEV}:https://management.azure.com/.default:2`,
      expires_on: String(clock.getTime() / 1000 + 3600),
      resource: "https://management.azure.com/",
      token_type: "Bearer",
      client_id: AGENT_DEV,
    });
    // One audit event for a new token, not for each request.
    await identityToken(token);
    expect((await actions()).filter((action) => action === "identity.token")).toHaveLength(1);
    expect(await actions()).toContain("identity.bind");

    // The client can name the identity, but only the identity of the sandbox.
    expect((await identityToken(token, `resource=https://graph.microsoft.com&client_id=${AGENT_DEV}`)).status).toBe(200);
    expect((await identityToken(token, `resource=https://graph.microsoft.com&client_id=${AGENT_PROD}`)).status).toBe(403);
    expect((await identityToken(token, "resource=https://graph.microsoft.com&mi_res_id=x")).status).toBe(400);
    expect((await identityToken(token, "resource=")).status).toBe(400);

    // A different record field does not remove the identity, and the sandbox cannot change it.
    await api("alice", "PUT", "/v1/sandboxes/sbx_1", { state: "stopped" });
    expect((await api(token, "PUT", "/v1/sandboxes/sbx_1", { identity: null, state: "running" })).body.sandbox.identity).toBe("agent-team-dev");
    // The identity is fixed: the engineer cannot remove it or change it. The same value is not a change.
    expect((await api("alice", "PUT", "/v1/sandboxes/sbx_1", { identity: null })).status).toBe(409);
    expect((await api("alice", "PUT", "/v1/sandboxes/sbx_1", { identity: "agent-team-prod" })).status).toBe(409);
    expect((await api("alice", "PUT", "/v1/sandboxes/sbx_1", { identity: "agent-team-dev" })).status).toBe(200);
    expect((await identityToken(token)).status).toBe(200);
  });

  test("the token request needs a good sandbox token", async () => {
    await api("alice", "PUT", "/v1/sandboxes/sbx_1", { ...LOCAL, identity: "agent-team-dev" });
    const token = await sandboxToken("alice", "sbx_1");
    expect((await identityToken("")).status).toBe(401);
    expect((await identityToken("alice")).status).toBe(401);
    // A child sandbox has no identity of its parent.
    const child = (await api(token, "POST", "/v1/sandboxes/sbx_child/token")).body.token;
    expect((await identityToken(child)).status).toBe(403);
    // After the delete of the sandbox, its token gets nothing.
    expect((await identityToken(token)).status).toBe(200);
    await api("alice", "DELETE", "/v1/sandboxes/sbx_1");
    expect((await identityToken(token)).status).toBe(401);
  });

  test("the bind obeys the settings", async () => {
    expect((await api("bob", "PUT", "/v1/sandboxes/sbx_b", { ...LOCAL, identity: "agent-team-prod" })).status).toBe(403);
    expect((await api("bob", "PUT", "/v1/sandboxes/sbx_b", { ...LOCAL, identity: "nothing" })).status).toBe(403);
    expect((await api("bob", "PUT", "/v1/sandboxes/sbx_b", { ...LOCAL, identity: 5 })).status).toBe(400);
    // Alice can use the identity, but not on her computer.
    const refused = await api("alice", "PUT", "/v1/sandboxes/sbx_a", { ...LOCAL, identity: "agent-team-prod" });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toContain("only a cloud sandbox");
    expect((await api("bob", "POST", "/v1/sandboxes", { name: "cloud", identity: "agent-team-prod" })).status).toBe(403);
  });

  test("an identity that does not permit local use stays in the cloud", async () => {
    const made = await api("alice", "POST", "/v1/sandboxes", { name: "cloud", identity: "agent-team-prod" });
    expect(made.status).toBe(201);
    const id = made.body.sandbox.sandboxId as string;
    expect(made.body.sandbox.identity).toBe("agent-team-prod");
    const token = await sandboxToken("alice", id);
    expect((await identityToken(token)).body.client_id).toBe(AGENT_PROD);

    // "sand move" to the computer of the engineer: the record has a different backend. The identity stays, but it gives no token.
    await api("alice", "PUT", `/v1/sandboxes/${id}`, { backend: "docker", location: "laptop" });
    const local = await identityToken(token);
    expect(local.status).toBe(403);
    expect(local.body.error.message).toContain("only a cloud sandbox");
    // Back in the cloud, it works again.
    await api("alice", "PUT", `/v1/sandboxes/${id}`, { backend: "azure", location: "cloud" });
    expect((await identityToken(token)).status).toBe(200);
    // No placement: no token.
    await api("alice", "DELETE", `/v1/sandboxes/${id}/placement`);
    expect((await identityToken(token)).status).toBe(403);
  });

  test("a refusal of Entra goes to the sandbox as an error", async () => {
    await api("alice", "PUT", "/v1/sandboxes/sbx_1", { ...LOCAL, identity: "agent-team-dev" });
    entra.refuse = "AADSTS700016: no such application\nTrace ID: 2";
    const answer = await identityToken(await sandboxToken("alice", "sbx_1"));
    expect(answer.status).toBe(502);
    expect(answer.body.error).toEqual({ code: "identity", message: "Entra refused the token request: AADSTS700016: no such application" });
  });
});
