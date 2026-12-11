import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileCommand } from "../src/cli/profiles.ts";
import { readConfig, selectProfile } from "../src/client/config.ts";
import { AzureBackend } from "../src/backends/azure.ts";
import { FakeBackend } from "../src/backends/fake.ts";
import { feedNamesProblem, feedSelectionDeprecation, feedSelectionProblem } from "../src/contract/feeds.ts";
import { SessionPolicy, sessionPolicyProblem } from "../src/contract/session.ts";
import { parseAgentSettings } from "../src/control/agents.ts";
import { catalogView, effectiveFeeds, feedEgressHosts, parseFeedCatalog, routePrefix, unknownIdentityFeeds } from "../src/control/feeds.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { egressAllows } from "../src/proxy/proxy.ts";

/** Slice 1 of the package feeds (docs/package-feeds.md): the catalog, the selection, the effective set, the egress hosts. */

const ORG = "https://pkgs.dev.azure.com/contoso/build/_packaging";
const MI = "00000000-0000-0000-0000-0000000000f1";

const CATALOG = {
  "contoso-nuget": { kind: "nuget", url: `${ORG}/internal/nuget/v3/index.json`, credential: { person: "azure-devops", agent: { managedIdentity: MI } }, default: true, configure: true },
  "contoso-npm": { kind: "npm", url: `${ORG}/internal/npm/registry/`, credential: { person: "azure-devops", shared: { secret: "feeds-npm-pat" } }, scopes: ["@contoso"] },
  "agent-only": { kind: "nuget", url: `${ORG}/agents/nuget/v3/index.json`, credential: { agent: { secret: "feeds-agents-pat", username: "sand" } } },
  nuget: { kind: "nuget", url: "https://api.nuget.org/v3/index.json", public: true, default: true },
  pypi: { kind: "pypi", url: "https://pypi.org/simple/", public: true },
};
const catalog = () => parseFeedCatalog(JSON.stringify(CATALOG));
const bad = (value: unknown) => () => parseFeedCatalog(JSON.stringify(value));

describe("the catalog (SAND_FEEDS)", () => {
  test("a valid catalog: the route prefix, the content hosts, the credentials; empty or unset is no feeds", () => {
    const feeds = catalog();
    expect([...feeds.keys()]).toEqual(Object.keys(CATALOG));
    const nuget = feeds.get("contoso-nuget")!;
    expect(nuget.host).toBe("pkgs.dev.azure.com");
    expect(nuget.prefixes).toEqual(["/contoso/build/_packaging/internal/nuget/"]);
    expect(nuget.contentHosts).toEqual(["*.blob.core.windows.net"]);
    expect(nuget.credential).toEqual({ person: "azure-devops", agent: { managedIdentity: MI } });
    expect(feeds.get("contoso-npm")!.prefixes).toEqual(["/contoso/build/_packaging/internal/npm/"]);
    expect(feeds.get("nuget")!.prefixes).toEqual(["/v3/"]);
    expect(feeds.get("nuget")!.contentHosts).toEqual(["globalcdn.nuget.org"]);
    expect(feeds.get("pypi")!.contentHosts).toEqual(["files.pythonhosted.org"]);
    expect(parseFeedCatalog(undefined).size).toBe(0);
    expect(parseFeedCatalog(" ").size).toBe(0);
  });

  test("the route prefix: the protocol part of Azure Artifacts, the folder of a NuGet index, else the path", () => {
    expect(routePrefix("nuget", new URL("https://pkgs.dev.azure.com/o/_packaging/f/nuget/v3/index.json"))).toBe("/o/_packaging/f/nuget/");
    expect(routePrefix("npm", new URL("https://pkgs.dev.azure.com/o/p/_packaging/f/npm/registry/"))).toBe("/o/p/_packaging/f/npm/");
    expect(routePrefix("nuget", new URL("https://nuget.example.test/feed/index.json"))).toBe("/feed/");
    expect(routePrefix("http", new URL("https://files.example.test/tools"))).toBe("/tools/");
  });

  test("the paths of an entry (the ID form) are prefixes too", () => {
    const feeds = parseFeedCatalog(JSON.stringify({ a: { ...CATALOG["contoso-nuget"], paths: ["/contoso/1111/_packaging/2222/nuget/"] } }));
    expect(feeds.get("a")!.prefixes).toEqual(["/contoso/build/_packaging/internal/nuget/", "/contoso/1111/_packaging/2222/nuget/"]);
  });

  test("a bad catalog stops the start, with the name and the key", () => {
    const cases: [unknown, string][] = [
      [[], "JSON object"],
      [{ "Bad Name": CATALOG.nuget }, "feed name"],
      [{ a: { ...CATALOG.nuget, extra: 1 } }, 'unknown key "extra"'],
      [{ a: { ...CATALOG.nuget, kind: "apt" } }, '"kind" of "a"'],
      [{ a: { ...CATALOG.nuget, url: "http://api.nuget.org/v3/index.json" } }, "https URL"],
      [{ a: { ...CATALOG.nuget, url: "https://u:p@api.nuget.org/v3/index.json" } }, "https URL"],
      [{ a: { ...CATALOG.nuget, url: "https://api.nuget.org:444/v3/index.json" } }, "https URL"],
      [{ a: { ...CATALOG.nuget, url: "https://api.nuget.org/v3/index.json?x=1" } }, "https URL"],
      [{ a: { ...CATALOG.nuget, default: "yes" } }, '"default" of "a"'],
      [{ a: { ...CATALOG.nuget, paths: ["no-slash"] } }, '"paths" of "a"'],
      [{ a: { ...CATALOG.nuget, paths: ["/a/*/"] } }, '"paths" of "a"'],
      [{ a: { ...CATALOG.nuget, paths: ["/a/../b/"] } }, '"paths" of "a"'],
      [{ a: { ...CATALOG.nuget, contentHosts: ["not a host"] } }, '"contentHosts" of "a"'],
      [{ a: { ...CATALOG.nuget, scopes: ["@x"] } }, "only for the kind npm"],
      [{ a: { ...CATALOG["contoso-npm"], scopes: ["contoso"] } }, '"scopes" of "a"'],
      [{ a: { ...CATALOG.nuget, form: "basic" } }, 'public feed "a"'],
      [{ a: { ...CATALOG.nuget, credential: { shared: { secret: "s" } } } }, 'public feed "a"'],
      [{ a: { kind: "nuget", url: CATALOG["contoso-nuget"].url } }, 'needs "credential"'],
      [{ a: { kind: "nuget", url: CATALOG["contoso-nuget"].url, credential: {} } }, '"person", "agent" or "shared"'],
      [{ a: { kind: "nuget", url: CATALOG["contoso-nuget"].url, credential: { person: "entra" } } }, "not built yet"],
      [{ a: { kind: "nuget", url: CATALOG["contoso-nuget"].url, credential: { agent: { githubApp: "x" } } } }, "not built yet"],
      [{ a: { kind: "oci", url: "https://contoso.azurecr.io/v2/", credential: { shared: { secret: "s" } } } }, "not built yet"],
      [{ a: { kind: "nuget", url: "https://nuget.example.test/index.json", credential: { person: "azure-devops" } } }, "only for an Azure Artifacts host"],
      [{ a: { kind: "nuget", url: "https://nuget.example.test/index.json", credential: { agent: { managedIdentity: MI } } } }, "only for an Azure Artifacts host"],
      [{ a: { kind: "nuget", url: CATALOG["contoso-nuget"].url, credential: { agent: { managedIdentity: "not-a-guid" } } } }, "client ID"],
      [{ a: { kind: "nuget", url: CATALOG["contoso-nuget"].url, credential: { shared: { secret: "s", username: "a:b" } } } }, "username"],
      [{ a: { kind: "nuget", url: CATALOG["contoso-nuget"].url, credential: { shared: { secret: "s", extra: 1 } } } }, 'unknown key "extra"'],
    ];
    for (const [value, message] of cases) {
      expect(bad(value)).toThrow("SAND_FEEDS is not valid");
      expect([JSON.stringify(value), (() => { try { bad(value)(); return ""; } catch (error) { return (error as Error).message; } })()]).toEqual([JSON.stringify(value), expect.stringContaining(message)]);
    }
  });

  test("two feeds on the same host and path stop the start; NuGet and npm of one Azure feed do not overlap", () => {
    expect(bad({ a: CATALOG["contoso-nuget"], b: { ...CATALOG["contoso-nuget"], url: `${ORG}/internal/nuget/v3/other.json` } })).toThrow('"a" and "b" match the same host and path');
    expect(bad({ a: CATALOG["contoso-nuget"], b: { ...CATALOG["contoso-nuget"], url: `${ORG.toUpperCase().replace("HTTPS://PKGS.DEV.AZURE.COM", "https://pkgs.dev.azure.com")}/INTERNAL/nuget/v3/index.json` } })).toThrow("the same host and path");
    expect(bad({ a: { kind: "http", url: "https://files.example.test/tools/", public: true }, b: { kind: "http", url: "https://files.example.test/tools/x/", public: true } })).toThrow("the same host and path");
    expect(bad({ a: CATALOG["contoso-nuget"], b: { ...CATALOG.pypi, url: "https://pkgs.dev.azure.com/other/", public: true, kind: "http", paths: ["/contoso/build/_packaging/internal/"] } })).toThrow("the same host and path");
    expect(catalog().size).toBe(5);
  });

  test("the catalog view has no secret name and no client ID", () => {
    const view = catalogView(catalog());
    expect(view.find((item) => item.name === "contoso-nuget")).toEqual({
      name: "contoso-nuget", kind: "nuget", url: CATALOG["contoso-nuget"].url, public: false, default: true, configure: true, credentials: ["person", "agent"],
    });
    expect(JSON.stringify(view)).not.toContain(MI);
    expect(JSON.stringify(view)).not.toContain("feeds-npm-pat");
  });

  test("identities[].feeds: a list of known names; a name the catalog does not have stops the start", () => {
    const settings = parseAgentSettings(JSON.stringify({
      blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
      identities: [{ name: "agent-a", blueprint: "dev", clientId: "00000000-0000-0000-0000-0000000000a1", users: ["*"], feeds: ["contoso-nuget", "gone"] }],
    }));
    expect(settings!.identities[0]!.feeds).toEqual(["contoso-nuget", "gone"]);
    expect(unknownIdentityFeeds(catalog(), settings!.identities)).toEqual(['"gone" of the identity "agent-a"']);
    for (const feeds of [["Bad"], "contoso-nuget", ["a", "a"]]) {
      expect(() => parseAgentSettings(JSON.stringify({
        blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
        identities: [{ name: "agent-a", blueprint: "dev", clientId: "00000000-0000-0000-0000-0000000000a1", users: ["*"], feeds }],
      }))).toThrow('"feeds" of "agent-a"');
    }
  });
});

describe("the effective set", () => {
  const person = { agent: null, cloud: true };
  const names = (result: ReturnType<typeof effectiveFeeds>) => result.feeds.map((feed) => [feed.entry.name, feed.credential.owner === "public" ? "public" : `${feed.credential.owner}:${feed.credential.source}`]);

  test("a person's sandbox: each feed with a person or shared credential, with no selection; person before shared, never agent", () => {
    const result = effectiveFeeds(catalog(), null, person, null);
    expect(names(result)).toEqual([["contoso-nuget", "person:azure-devops"], ["contoso-npm", "person:azure-devops"], ["nuget", "public"]]);
    expect(result.leftOut).toEqual([{ name: "agent-only", reason: "the feed has no credential for a person's sandbox" }]);
    const shared = parseFeedCatalog(JSON.stringify({ gh: { kind: "npm", url: "https://npm.pkg.github.com/", credential: { shared: { secret: "gh-read" } } } }));
    expect(names(effectiveFeeds(shared, null, person, null))).toEqual([["gh", "shared:secret"]]);
  });

  test("an agent sandbox with no selection gets the feeds of its identity; agent on the cloud, else shared", () => {
    const agent = { identity: "agent-a", feeds: ["contoso-nuget", "contoso-npm", "agent-only"] };
    expect(names(effectiveFeeds(catalog(), null, { agent, cloud: true }, null))).toEqual([
      ["contoso-nuget", "agent:managedIdentity"], ["contoso-npm", "shared:secret"], ["agent-only", "agent:secret"], ["nuget", "public"],
    ]);
    // Agent Plane sends no selection and no `defaultFeeds`: an empty selection gives the same set.
    expect(names(effectiveFeeds(catalog(), { names: [], defaults: true }, { agent, cloud: true }, null))).toEqual(names(effectiveFeeds(catalog(), null, { agent, cloud: true }, null)));
    const local = effectiveFeeds(catalog(), null, { agent, cloud: false }, null);
    expect(names(local)).toEqual([["contoso-npm", "shared:secret"], ["nuget", "public"]]);
    expect(local.leftOut.map((item) => item.reason)).toEqual(["an agent credential serves only a sandbox on the cloud backend", "an agent credential serves only a sandbox on the cloud backend"]);
    const none = effectiveFeeds(catalog(), null, { agent: { identity: "agent-b" }, cloud: true }, null);
    expect(names(none)).toEqual([["nuget", "public"]]);
    expect(none.leftOut.map((item) => item.reason)).toEqual(Array(3).fill('the identity "agent-b" does not name it in "feeds"'));
  });

  test("the deprecated selection changes only the public feeds; it never adds or removes a feed with a credential", () => {
    const agent = { identity: "agent-a", feeds: ["contoso-nuget"] };
    // A name of a feed with a credential that the identity does not name: still left out.
    const chosen = effectiveFeeds(catalog(), { names: ["pypi", "agent-only"], defaults: false }, { agent, cloud: true }, null);
    expect(names(chosen)).toEqual([["contoso-nuget", "agent:managedIdentity"], ["pypi", "public"]]);
    expect(names(effectiveFeeds(catalog(), { names: ["pypi"], defaults: true }, person, null))).toEqual([
      ["contoso-nuget", "person:azure-devops"], ["contoso-npm", "person:azure-devops"], ["nuget", "public"], ["pypi", "public"],
    ]);
    const gone = effectiveFeeds(catalog(), { names: ["gone"], defaults: true }, person, null);
    expect(gone.leftOut[0]).toEqual({ name: "gone", reason: "not in the catalog of the deployment" });
  });

  test("the policy of the session only narrows; [] gives none; an unknown name is no error", () => {
    const result = effectiveFeeds(catalog(), { names: ["pypi"], defaults: true }, person, ["nuget", "not-there"]);
    expect(names(result)).toEqual([["nuget", "public"]]);
    expect(result.leftOut.map((item) => item.name)).toEqual(["contoso-nuget", "contoso-npm", "agent-only", "pypi"]);
    expect(names(effectiveFeeds(catalog(), null, person, []))).toEqual([]);
    const agent = { identity: "agent-a", feeds: ["contoso-nuget", "contoso-npm", "agent-only"] };
    expect(names(effectiveFeeds(catalog(), null, { agent, cloud: true }, ["contoso-npm"]))).toEqual([["contoso-npm", "shared:secret"]]);
    expect(names(effectiveFeeds(catalog(), null, { agent, cloud: true }, []))).toEqual([]);
  });

  test("the egress hosts: the host and content hosts of each public feed; only the content hosts of a credentialed feed (its host is a route)", () => {
    const result = effectiveFeeds(catalog(), { names: ["pypi"], defaults: true }, person, null);
    expect(feedEgressHosts(result.feeds)).toEqual(["*.blob.core.windows.net", "api.nuget.org", "globalcdn.nuget.org", "pypi.org", "files.pythonhosted.org"]);
  });
});

describe("the contract", () => {
  test("a selection and a name list", () => {
    expect(feedSelectionProblem({ names: ["a"], defaults: true })).toBeNull();
    for (const value of [null, [], { names: ["a"] }, { names: "a", defaults: true }, { names: ["A"], defaults: true }, { names: ["a", "a"], defaults: true }, { names: ["a"], defaults: true, x: 1 }]) {
      expect([JSON.stringify(value), feedSelectionProblem(value)]).not.toEqual([JSON.stringify(value), null]);
    }
    expect(feedNamesProblem(Array.from({ length: 51 }, (_, index) => `f${index}`), "--feed")).toContain("--feed");
  });

  test("policy.feeds: alone is a policy; a bad or repeated name is refused", () => {
    expect(sessionPolicyProblem(SessionPolicy.parse({ feeds: ["nuget"] }))).toBeNull();
    expect(sessionPolicyProblem(SessionPolicy.parse({ feeds: [] }))).toBeNull();
    expect(sessionPolicyProblem(SessionPolicy.parse({ feeds: ["nuget", "nuget"] }))).not.toBeNull();
    expect(SessionPolicy.safeParse({ feeds: ["Bad"] }).success).toBe(false);
  });
});

describe("the egress hosts on the backends", () => {
  test("the local proxy lets the allowHosts of the rules file out in deny and allow-list", () => {
    const file = { version: 1, control: "http://control.test", rules: [], allowHosts: ["api.nuget.org", "*.blob.core.windows.net"] } as never;
    for (const mode of ["deny", "allow-list"] as const) {
      expect(egressAllows({ mode, allowHosts: [] }, file, "api.nuget.org")).toBe(true);
      expect(egressAllows({ mode, allowHosts: [] }, file, "x.blob.core.windows.net")).toBe(true);
      expect(egressAllows({ mode, allowHosts: [] }, file, "blob.core.windows.net")).toBe(false);
      expect(egressAllows({ mode, allowHosts: [] }, file, "evil.test")).toBe(false);
    }
    expect(egressAllows({ mode: "deny", allowHosts: [] }, { version: 1, rules: [], allowHosts: ["*"] } as never, "evil.test")).toBe(false);
  });

  async function azureRules(egress: string, allowHosts: string[]) {
    const backend = new AzureBackend({ ruleSettleMs: 0 });
    const set: unknown[] = [];
    (backend as unknown as { api: unknown }).api = {
      get: async (id: string) => ({ id, state: "Running", labels: { "sand.egress": egress } }),
      setEgress: async (_id: string, policy: unknown) => void set.push(policy),
    };
    const rule = { host: "control.test", scheme: "https", path: "/gateway/*", headers: { authorization: "Bearer x" }, forward: { host: "control.test", scheme: "https" } };
    await backend.requestRules!.setRules({ backend: "azure", ref: "r1", generation: 1 }, [rule as never], allowHosts);
    return set[0] as { defaultAction: string; rules: { name: string; match: { host: string }; action: { type: string } }[] };
  }

  test("Azure: in deny each host is an Allow rule after the other rules; open gets none", async () => {
    const deny = await azureRules("deny", ["api.nuget.org", "*.blob.core.windows.net"]);
    expect(deny.rules.slice(1)).toEqual([
      { name: "sand-2", match: { host: "api.nuget.org" }, action: { type: "Allow" } },
      { name: "sand-3", match: { host: "*.blob.core.windows.net" }, action: { type: "Allow" } },
    ]);
    const open = await azureRules("open", ["api.nuget.org"]);
    expect(open.rules.length).toBe(1);
  });
});

describe("the control plane", () => {
  const verifier: UserVerifier = {
    async verify(token) {
      if (token !== "alice") throw new IdentityError("the token is not valid");
      return { id: "id-alice", tenant: "t", login: "alice@example.test" };
    },
  };
  let cloud: FakeBackend;
  let store: SqliteStore;
  let service: ControlPlane;

  beforeEach(async () => {
    cloud = new FakeBackend({ kind: "azure", requestRules: true });
    store = new SqliteStore();
    service = new ControlPlane({
      store, verifier, allowedUsers: new Set(["id-alice"]), sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [],
      cloud, cloudImage: "sand-base", cloudLocation: "testregion", plainRules: true, feeds: catalog(),
      agents: {
        settings: parseAgentSettings(JSON.stringify({
          blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
          identities: [{ name: "agent-demo-dev", blueprint: "dev", clientId: "00000000-0000-0000-0000-0000000000a1", users: ["*"], local: true }],
        }))!,
        tenantId: "00000000-0000-0000-0000-000000000001",
        tokens: { async token() { throw new Error("no Entra in this test"); } },
      },
    });
  });

  async function api(method: string, path: string, body?: unknown, token = "alice") {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  }

  test("GET /v1/feeds: the catalog view", async () => {
    const answer = await api("GET", "/v1/feeds");
    expect(answer.status).toBe(200);
    expect(answer.body.feeds.map((item: { name: string }) => item.name)).toEqual(Object.keys(CATALOG));
    expect(JSON.stringify(answer.body)).not.toContain("feeds-npm-pat");
  });

  test("a create keeps the deprecated selection; an unknown name is refused; the feeds route shows the effective set", async () => {
    const refused = await api("POST", "/v1/sandboxes", { name: "web", spec: { feeds: { names: ["nope"], defaults: true } } });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain('no feed "nope"');
    expect((await api("POST", "/v1/sandboxes", { name: "web", spec: { feeds: { names: ["pypi"] } } })).status).toBe(400);

    const made = await api("POST", "/v1/sandboxes", { name: "web", spec: { feeds: { names: ["pypi"], defaults: false } } });
    expect(made.status).toBe(201);
    const id = made.body.sandbox.sandboxId as string;
    expect((await store.getSandbox("id-alice", id))!.feeds).toEqual({ names: ["pypi"], defaults: false });
    const feeds = await api("GET", `/v1/sandboxes/${id}/feeds`);
    expect(feeds.status).toBe(200);
    expect(feeds.body).toEqual({
      selection: { names: ["pypi"], defaults: false },
      feeds: [{ name: "pypi", kind: "pypi", url: "https://pypi.org/simple/", credential: { owner: "public" }, rules: [], egressHosts: ["pypi.org", "files.pythonhosted.org"], configure: false }],
      // The feeds with a credential do not depend on the selection: this control plane cannot serve them.
      leftOut: [
        { name: "contoso-nuget", reason: "this control plane has no Azure DevOps login (SAND_AZURE_DEVOPS_ORGS)" },
        { name: "contoso-npm", reason: "this control plane has no Azure DevOps login (SAND_AZURE_DEVOPS_ORGS)" },
        { name: "agent-only", reason: "the feed has no credential for a person's sandbox" },
      ],
      policy: null,
    });
    // No selection: the public defaults of the catalog, and each feed with a person credential.
    const plain = (await api("POST", "/v1/sandboxes", { name: "other" })).body.sandbox.sandboxId as string;
    const defaults = (await api("GET", `/v1/sandboxes/${plain}/feeds`)).body;
    expect(defaults.selection).toEqual({ names: [], defaults: true });
    // This control plane has no Azure DevOps login: the feed of the person's login is left out, with the reason.
    expect(defaults.feeds.map((item: { name: string }) => item.name)).toEqual(["nuget"]);
    expect(defaults.leftOut.map((item: { name: string }) => item.name)).toEqual(["contoso-nuget", "contoso-npm", "agent-only"]);
    expect((await api("GET", "/v1/sandboxes/sbx_none/feeds")).status).toBe(404);
  });

  test("the rules of a sandbox carry the egress hosts of its public feeds", async () => {
    const id = (await api("POST", "/v1/sandboxes", { name: "web", spec: { feeds: { names: ["pypi"], defaults: false } } })).body.sandbox.sandboxId as string;
    expect((await api("POST", `/v1/sandboxes/${id}/token`)).status).toBe(201);
    const ref = (await store.getSandbox("id-alice", id))!.cloud!.ref;
    expect(cloud.allowHosts.get(ref)).toEqual(["pypi.org", "files.pythonhosted.org"]);
    // The same rules again: kept.
    expect((await api("POST", `/v1/sandboxes/${id}/token`)).body.rules).toBe("kept");
  });

  test("a sandbox with no feeds keeps the rule shape of before (no allowHosts)", async () => {
    const id = (await api("POST", "/v1/sandboxes", { name: "web", spec: { feeds: { names: [], defaults: false } } })).body.sandbox.sandboxId as string;
    expect((await api("POST", `/v1/sandboxes/${id}/token`)).status).toBe(201);
    const ref = (await store.getSandbox("id-alice", id))!.cloud!.ref;
    expect(cloud.allowHosts.get(ref)).toEqual([]);
  });

  test("a local sandbox that the CLI registers keeps its selection; the local proxy gets the egress hosts", async () => {
    const record = { name: "out", backend: "docker", location: "laptop", state: "running", identity: "agent-demo-dev", credentials: "outside" };
    expect((await api("PUT", "/v1/sandboxes/sbx_out", { ...record, feeds: { names: ["nope"], defaults: false } })).status).toBe(400);
    expect((await api("PUT", "/v1/sandboxes/sbx_out", { ...record, feeds: { names: ["pypi"], defaults: false } })).status).toBe(200);
    // A later registration with no feeds keeps them.
    expect((await api("PUT", "/v1/sandboxes/sbx_out", record)).status).toBe(200);
    expect((await store.getSandbox("id-alice", "sbx_out"))!.feeds).toEqual({ names: ["pypi"], defaults: false });
    const answer = (await api("POST", "/v1/sandboxes/sbx_out/token", { proxy: "local", held: null })).body;
    expect(answer.rules).toBe("local");
    expect(answer.allowHosts).toEqual(["pypi.org", "files.pythonhosted.org"]);
  });
});

describe("the profile key feeds", () => {
  const home = mkdtempSync(join(tmpdir(), "sand-feeds-profile-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test("sand profile set <name> feeds a,b keeps a list of names; a bad name is refused", () => {
    const log = console.log;
    console.log = () => {};
    try {
      profileCommand(home, ["set", "work", "feeds", "contoso-nuget, pypi"], { json: false, off: false });
      expect(() => profileCommand(home, ["set", "work", "feeds", "Bad"], { json: false, off: false })).toThrow('"feeds"');
    } finally {
      console.log = log;
    }
    const config = readConfig(home);
    expect(config.profiles?.work?.feeds).toEqual(["contoso-nuget", "pypi"]);
    expect(selectProfile(config, "work")!.profile.feeds).toEqual(["contoso-nuget", "pypi"]);
    expect(() => selectProfile({ profiles: { bad: { feeds: "pypi" as never } } }, "bad")).toThrow('the profile "bad": "feeds"');
  });
});

describe("the deprecated feed selection", () => {
  test("a warning names each part used, never an error", () => {
    expect(feedSelectionDeprecation({ profile: null, feed: false, noDefaults: false })).toBeNull();
    const one = feedSelectionDeprecation({ profile: null, feed: true, noDefaults: false })!;
    expect(one).toStartWith("sand: --feed is deprecated");
    expect(one).toContain("deprecated since 0.25.0 and will be removed in a future release");
    expect(one).not.toContain("next release");
    expect(one).not.toContain("sand profile unset");
    const all = feedSelectionDeprecation({ profile: "work", feed: true, noDefaults: true })!;
    expect(all).toContain('the key "feeds" of the profile "work", --feed, --no-default-feeds are deprecated');
    expect(all).toContain("only the public feeds");
    expect(all).toEndWith("sand profile unset work feeds");
  });
});
