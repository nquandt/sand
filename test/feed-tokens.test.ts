import { beforeEach, describe, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { parseAgentSettings } from "../src/control/agents.ts";
import { CloudFeedTokens, FeedTokenError, type FeedTokens } from "../src/control/feed-tokens.ts";
import { feedCredentialSources, parseFeedCatalog } from "../src/control/feeds.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

/**
 * Slice 3 of the package feeds (docs/package-feeds.md, section 6): the `managedIdentity` and `secret` sources, for
 * agent work and shared access, only in a cloud deployment. No real Azure: fakes for the identity and Key Vault.
 */

const MI = "00000000-0000-0000-0000-0000000000f1";
const AGENT = "agent:agent-demo-dev";

describe("CloudFeedTokens", () => {
  test("a managed identity token: one request for two callers, kept until 10 minutes before its end, then a new one", async () => {
    let clock = 1_000_000;
    const asked: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tokens = new CloudFeedTokens({
      now: () => clock,
      identity: (clientId) => ({
        async getToken(scope) {
          asked.push(`${clientId} ${scope}`);
          await gate;
          return { token: `mi-${asked.length}`, expiresOnTimestamp: clock + 60 * 60 * 1000 };
        },
      }),
    });
    const both = Promise.all([tokens.managedIdentity(MI), tokens.managedIdentity(MI)]);
    release();
    expect(await both).toEqual(["mi-1", "mi-1"]);
    expect(asked).toEqual([`${MI} 499b84ac-1321-427f-aa17-267ca6975798/.default`]);
    clock += 49 * 60 * 1000;
    expect(await tokens.managedIdentity(MI)).toBe("mi-1");
    clock += 2 * 60 * 1000;
    expect(await tokens.managedIdentity(MI)).toBe("mi-2");
  });

  test("a failed token is not kept, and the next request has a new source", async () => {
    let made = 0;
    let fail = true;
    const tokens = new CloudFeedTokens({
      identity: () => {
        made++;
        return {
          async getToken() {
            if (fail) throw new Error("no identity endpoint");
            return { token: "mi-ok", expiresOnTimestamp: Date.now() + 3_600_000 };
          },
        };
      },
    });
    await expect(tokens.managedIdentity(MI)).rejects.toThrow(new FeedTokenError(`no token of the managed identity ${MI}: no identity endpoint`));
    fail = false;
    expect(await tokens.managedIdentity(MI)).toBe("mi-ok");
    expect(made).toBe(2);
  });

  test("a Key Vault secret: the vault URL, the token of the service, kept 10 minutes; a refusal names no value", async () => {
    let clock = 0;
    const seen: { url: string; authorization: string | null }[] = [];
    const answers: Response[] = [Response.json({ value: "secret-one" }), Response.json({ value: "secret-two" }), new Response("{}", { status: 403 })];
    const tokens = new CloudFeedTokens({
      now: () => clock,
      identity: () => {
        throw new Error("unused");
      },
      vault: "https://sand-kv.vault.azure.net/",
      vaultToken: async () => "vault-token",
      fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
        return answers.shift()!;
      }) as typeof fetch,
    });
    expect(await tokens.secret("feed-shared")).toBe("secret-one");
    expect(await tokens.secret("feed-shared")).toBe("secret-one");
    clock += 10 * 60 * 1000 + 1;
    expect(await tokens.secret("feed-shared")).toBe("secret-two");
    expect(seen).toEqual([
      { url: "https://sand-kv.vault.azure.net/secrets/feed-shared?api-version=7.4", authorization: "Bearer vault-token" },
      { url: "https://sand-kv.vault.azure.net/secrets/feed-shared?api-version=7.4", authorization: "Bearer vault-token" },
    ]);
    const error = await tokens.secret("other").catch((caught: unknown) => caught);
    expect(error).toEqual(new FeedTokenError('Key Vault refused the secret "other": HTTP 403'));
    await expect(new CloudFeedTokens({ identity: () => ({ getToken: async () => null }) }).secret("feed-shared")).rejects.toThrow("no Key Vault");
    await expect(tokens.secret("../keys/x")).rejects.toThrow("is not a Key Vault secret name");
  });
});

const CATALOG = {
  "agent-feed": { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/agents/nuget/v3/index.json", credential: { agent: { managedIdentity: MI } } },
  "shared-feed": { kind: "npm", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/shared/npm/registry/", credential: { shared: { secret: "feed-shared", username: "machine" } }, form: "basic" },
  "agent-secret": { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/vault/nuget/v3/index.json", credential: { agent: { secret: "feed-agent" } } },
};

test("feedCredentialSources: the managed identities and secrets of the catalog, each once", () => {
  expect(feedCredentialSources(parseFeedCatalog(JSON.stringify(CATALOG)))).toEqual({ identities: [MI], secrets: ["feed-shared", "feed-agent"] });
});

describe("the agent and shared sources in /feeds/forward", () => {
  const verifier: UserVerifier = {
    async verify(token) {
      if (token !== "alice") throw new IdentityError("the token is not valid");
      return { id: "id-alice", tenant: "t", login: "alice@example.test" };
    },
  };
  let cloud: FakeBackend;
  let store: SqliteStore;
  let service: ControlPlane;
  let seen: { url: string; authorization: string | null }[];
  let fakeTokens: FeedTokens & { fail: boolean };

  async function makeService(tokens: FeedTokens | undefined) {
    cloud = new FakeBackend({ kind: "azure", requestRules: true });
    store = new SqliteStore();
    service = new ControlPlane({
      store, verifier, allowedUsers: new Set(["id-alice"]), sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [],
      cloud, cloudImage: "sand-base", cloudLocation: "testregion", plainRules: true,
      feeds: parseFeedCatalog(JSON.stringify(CATALOG)),
      ...(tokens ? { feedTokens: tokens } : {}),
      agents: {
        settings: parseAgentSettings(JSON.stringify({
          blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
          identities: [{ name: "agent-demo-dev", blueprint: "dev", clientId: "00000000-0000-0000-0000-0000000000a1", users: ["*"], local: true, feeds: ["agent-feed", "shared-feed", "agent-secret"] }],
        }))!,
        tenantId: "00000000-0000-0000-0000-000000000001",
        tokens: { async token() { throw new Error("no Entra in this test"); } },
      },
      forwardFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
  }

  beforeEach(async () => {
    seen = [];
    fakeTokens = {
      fail: false,
      async managedIdentity(clientId) {
        if (this.fail) throw new FeedTokenError(`no token of the managed identity ${clientId}`);
        return `mi-token-of-${clientId}`;
      },
      async secret(name) {
        if (this.fail) throw new FeedTokenError(`Key Vault refused the secret "${name}": HTTP 403`);
        return `value-of-${name}`;
      },
    };
    await makeService(fakeTokens);
  });

  /** A sandbox of the agent owner, made from a sandbox of alice: on the cloud backend, or as a Docker sandbox. */
  async function agentSandbox(where: "cloud" | "docker") {
    const answer = await service.fetch(new Request("http://control.test/v1/sandboxes", {
      method: "POST", headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: JSON.stringify({ name: "agent-work", spec: { feeds: { names: ["agent-feed", "shared-feed", "agent-secret"], defaults: false } } }),
    }));
    const made = (await answer.json()) as { sandbox: { sandboxId: string } };
    const entry = (await store.getSandbox("id-alice", made.sandbox.sandboxId))!;
    await store.upsertUser({ id: AGENT, tenant: "t", login: AGENT });
    const agentEntry = {
      ...entry, userId: AGENT, identity: "agent-demo-dev", credentialsOutside: true,
      ...(where === "docker" ? { backend: "docker", cloud: null } : {}),
    };
    await store.putSandbox(agentEntry as typeof entry);
    const token = `sbt_sandbox-token-${where}`;
    // An agent owner is admitted by its agent host; this test has none, so it admits the agent owner here.
    (service as unknown as { isAllowedUser(id: string): Promise<boolean> }).isAllowedUser = async (id) => id === AGENT || id === "id-alice";
    await store.putSandboxToken({ hash: await hashToken(token), userId: AGENT, sandboxId: entry.sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    return { entry: (await store.getSandbox(AGENT, entry.sandboxId))!, token, where };
  }

  const feedsOf = (entry: unknown) =>
    (service as unknown as { feedsOf(e: unknown): Promise<{ feeds: { entry: { name: string }; credential: unknown }[]; leftOut: unknown[] }> }).feedsOf(entry);

  function forward(sandbox: { token: string; where: string }, path: string) {
    const names = sandbox.where === "cloud" ? ["x-fake-original-host", "x-fake-original-target"] : ["x-sand-original-host", "x-sand-original-target"];
    return service.fetch(new Request("http://control.test/feeds/forward", {
      headers: { authorization: `Bearer ${sandbox.token}`, [names[0]!]: "pkgs.dev.azure.com", [names[1]!]: path },
    }));
  }

  test("a cloud agent sandbox: the managed identity token, and the Key Vault secrets (Basic with the user name of the secret)", async () => {
    const sandbox = await agentSandbox("cloud");
    const { feeds, leftOut } = await feedsOf(sandbox.entry);
    expect(feeds.map((feed) => [feed.entry.name, feed.credential])).toEqual([
      ["agent-feed", { owner: "agent", source: "managedIdentity" }],
      ["shared-feed", { owner: "shared", source: "secret" }],
      ["agent-secret", { owner: "agent", source: "secret" }],
    ]);
    expect(leftOut).toEqual([]);
    expect((await forward(sandbox, "/contoso/build/_packaging/agents/nuget/v3/index.json")).status).toBe(200);
    expect((await forward(sandbox, "/contoso/build/_packaging/shared/npm/registry/@contoso%2flib")).status).toBe(200);
    expect((await forward(sandbox, "/contoso/build/_packaging/vault/nuget/v3/index.json")).status).toBe(200);
    expect(seen.map((item) => item.authorization)).toEqual([
      `Bearer mi-token-of-${MI}`,
      `Basic ${Buffer.from("machine:value-of-feed-shared").toString("base64")}`,
      "Bearer value-of-feed-agent",
    ]);
  });

  test("managedIdentity on Docker: the agent credential is left out; the shared secret still serves; the route refuses", async () => {
    const sandbox = await agentSandbox("docker");
    const { feeds, leftOut } = await feedsOf(sandbox.entry);
    expect(feeds.map((feed) => [feed.entry.name, feed.credential])).toEqual([["shared-feed", { owner: "shared", source: "secret" }]]);
    expect(leftOut).toEqual([
      { name: "agent-feed", reason: "an agent credential serves only a sandbox on the cloud backend" },
      { name: "agent-secret", reason: "an agent credential serves only a sandbox on the cloud backend" },
    ]);
    const refused = await forward(sandbox, "/contoso/build/_packaging/agents/nuget/v3/index.json");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('sand: This sandbox does not get the package feed "agent-feed" (an agent credential serves only a sandbox on the cloud backend)');
    expect((await forward(sandbox, "/contoso/build/_packaging/shared/npm/registry/x")).status).toBe(200);
    expect(seen.map((item) => item.authorization)).toEqual([`Basic ${Buffer.from("machine:value-of-feed-shared").toString("base64")}`]);
  });

  test("a person's sandbox never uses an agent credential", async () => {
    const answer = await service.fetch(new Request("http://control.test/v1/sandboxes", {
      method: "POST", headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: JSON.stringify({ name: "mine" }),
    }));
    const id = ((await answer.json()) as { sandbox: { sandboxId: string } }).sandbox.sandboxId;
    const { feeds, leftOut } = await feedsOf((await store.getSandbox("id-alice", id))!);
    expect(feeds.map((feed) => feed.entry.name)).toEqual(["shared-feed"]);
    expect(leftOut).toEqual([
      { name: "agent-feed", reason: "the feed has no credential for a person's sandbox" },
      { name: "agent-secret", reason: "the feed has no credential for a person's sandbox" },
    ]);
  });

  test("a credential that fails is a 502 sand: text with no value and no source detail", async () => {
    const sandbox = await agentSandbox("cloud");
    fakeTokens.fail = true;
    const answer = await forward(sandbox, "/contoso/build/_packaging/agents/nuget/v3/index.json");
    expect(answer.status).toBe(502);
    const text = await answer.text();
    expect(text).toContain('sand: The control plane could not get the credential of the feed "agent-feed"');
    expect(text).not.toContain(MI);
    expect(seen).toEqual([]);
    expect((await store.listAudit(100)).filter((event) => event.action === "feed.refused").length).toBe(1);
  });

  test("a control plane with no managed identity or Key Vault leaves those feeds out, with the reason", async () => {
    await makeService(undefined);
    const sandbox = await agentSandbox("cloud");
    const { feeds, leftOut } = await feedsOf(sandbox.entry);
    expect(feeds).toEqual([]);
    expect(leftOut.length).toBe(3);
    expect(leftOut[0]).toEqual({ name: "agent-feed", reason: "this control plane has no managed identity or Key Vault for the credential agent managedIdentity (a cloud deployment has them)" });
  });
});
