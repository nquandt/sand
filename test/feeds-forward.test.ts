import { beforeEach, describe, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { parseAgentSettings } from "../src/control/agents.ts";
import { AzureDevOpsHost } from "../src/control/azure-devops.ts";
import { parseFeedCatalog } from "../src/control/feeds.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { addFeedIdPaths, feedIdGapMessages } from "../scripts/deployment-config.ts";
import { findRule, outgoing } from "../src/proxy/proxy.ts";

/**
 * Slice 2 of the package feeds (docs/package-feeds.md, section 4.1): the feed routes and /feeds/forward, with the
 * person's Azure DevOps login. The upstream is a fake Azure Artifacts in memory (the forward fetch of the service).
 */

const PROJECT_ID = "00000000-0000-0000-0000-0000000000c1";
const FEED_ID = "00000000-0000-0000-0000-0000000000d1";
const BY_NAME = "/contoso/build/_packaging/internal/nuget/";
const BY_ID = `/contoso/${PROJECT_ID}/_packaging/${FEED_ID}/nuget/`;
const ADO_ACCESS = "ado-access-of-alice";

const CATALOG = {
  work: { kind: "nuget", url: `https://pkgs.dev.azure.com${BY_NAME}v3/index.json`, credential: { person: "azure-devops" }, paths: [BY_ID], default: true },
  "work-npm": { kind: "npm", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/internal/npm/registry/", credential: { person: "azure-devops" }, form: "basic" },
  "other-team": { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/other/_packaging/secret/nuget/v3/index.json", credential: { person: "azure-devops" } },
  "shared-only": { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/build/_packaging/shared/nuget/v3/index.json", credential: { shared: { secret: "feed-shared" } } },
  nuget: { kind: "nuget", url: "https://api.nuget.org/v3/index.json", public: true },
};

/** The fake Azure Artifacts: what it got, and its answers by path. */
interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: RequestInit["redirect"];
}
let seen: Seen[];
/** The readers of the feeds: a token that is not here gets 401 with no header; "other-team" is 404 for alice. */
function artifacts(url: URL, init: RequestInit): Response {
  const auth = new Headers(init.headers).get("authorization") ?? "";
  const bearer = auth === `Bearer ${ADO_ACCESS}`;
  const basic = auth === `Basic ${Buffer.from(`sand:${ADO_ACCESS}`).toString("base64")}`;
  if (!bearer && !basic) return new Response("", { status: 401 });
  const path = url.pathname;
  if (path.startsWith("/contoso/other/")) return new Response("not found", { status: 404 });
  if (path === `${BY_NAME}v3/index.json`) {
    return Response.json({ version: "3.0.0", resources: [{ "@id": `https://pkgs.dev.azure.com${BY_ID}v3/flat2/`, "@type": "PackageBaseAddress/3.0.0" }] });
  }
  if (path === `${BY_ID}v3/flat2/contoso.lib/index.json`) return Response.json({ versions: ["1.0.0"] });
  if (path === `${BY_ID}v3/flat2/contoso.lib/1.0.0/contoso.lib.1.0.0.nupkg`) {
    return new Response(null, { status: 303, headers: { location: "https://pkgsprodsu3weu.blob.core.windows.net/b/x.nupkg?sv=1&sig=abc" } });
  }
  if (path === `${BY_ID}v3/flat2/evil/1.0.0/evil.1.0.0.nupkg`) return new Response(null, { status: 302, headers: { location: "https://evil.example.test/x" } });
  if (path === `${BY_ID}v3/flat2/plain/1.0.0/plain.1.0.0.nupkg`) return new Response(null, { status: 302, headers: { location: "http://pkgsprodsu3weu.blob.core.windows.net/x" } });
  if (path === "/contoso/build/_packaging/internal/npm/registry/@contoso%2flib") return Response.json({ name: "@contoso/lib" });
  if (path === `${BY_ID}v3/flat2/big/index.json`) {
    // A body in parts: the service streams it.
    const parts = ["one,", "two,", "three"];
    return new Response(new ReadableStream({ pull(controller) { const next = parts.shift(); if (next === undefined) controller.close(); else controller.enqueue(new TextEncoder().encode(next)); } }), { headers: { "set-cookie": "x=1", "content-type": "text/plain" } });
  }
  return new Response("no such package", { status: 404 });
}

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: "id-alice", tenant: "t", login: "alice@example.test" };
  },
};

let cloud: FakeBackend;
let store: SqliteStore;
let service: ControlPlane;
let sealer: AesSealer;

async function makeService(options: { ado?: boolean } = {}) {
  cloud = new FakeBackend({ kind: "azure", requestRules: true });
  store = new SqliteStore();
  sealer = await AesSealer.fromBase64(AesSealer.newKey());
  const ado = new AzureDevOpsHost({ tenantId: "t", clientId: "c", assertion: async () => "unused", organizations: ["contoso"] });
  service = new ControlPlane({
    store, verifier, allowedUsers: new Set(["id-alice"]), sealer, providers: [],
    cloud, cloudImage: "sand-base", cloudLocation: "testregion", plainRules: true,
    feeds: parseFeedCatalog(JSON.stringify(CATALOG)),
    gitHosts: options.ado === false ? [] : [ado],
    agents: {
      settings: parseAgentSettings(JSON.stringify({
        blueprints: { dev: "00000000-0000-0000-0000-0000000000b1" },
        identities: [{ name: "agent-demo-dev", blueprint: "dev", clientId: "00000000-0000-0000-0000-0000000000a1", users: ["*"], local: true }],
      }))!,
      tenantId: "00000000-0000-0000-0000-000000000001",
      tokens: { async token() { throw new Error("no Entra in this test"); } },
    },
    forwardFetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({ url: url.href, method: init!.method!, headers: Object.fromEntries(new Headers(init!.headers)), redirect: init!.redirect });
      return artifacts(url, init!);
    }) as typeof fetch,
  });
}

async function login(access = ADO_ACCESS) {
  await store.putCredential({
    userId: "id-alice", provider: "azure-devops",
    sealed: await sealer.seal(JSON.stringify({ access, refresh: "refresh-x", expires: 4_102_444_800_000, via: "obo" }), "id-alice/azure-devops"),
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
  return { status: answer.status, body: (await answer.json()) as any };
}

/** A cloud sandbox with its rules set: the sandbox token (from the rules) and the rules. */
async function sandbox() {
  const id = (await api("POST", "/v1/sandboxes", { name: "web" })).body.sandbox.sandboxId as string;
  expect((await api("POST", `/v1/sandboxes/${id}/token`)).status).toBe(201);
  const ref = (await store.getSandbox("id-alice", id))!.cloud!.ref;
  const rules = cloud.rules.get(ref)!;
  const token = rules[0]!.headers.authorization!.replace(/^Bearer /, "");
  return { id, ref, rules, token };
}

/** A request as the egress layer sends it after a feed rule. */
function forward(token: string, host: string, target: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  const headers = new Headers({ authorization: `Bearer ${token}`, "x-fake-original-host": host, "x-fake-original-target": target, ...init.headers });
  return service.fetch(new Request("http://control.test/feeds/forward", { method: init.method ?? "GET", headers }));
}

const audits = async (action: string) => (await store.listAudit(100)).filter((event) => event.action === action).map((event) => event.detail as Record<string, unknown>);

describe("the feed rules", () => {
  test("each prefix of each feed with a credential is a rule for every method to /feeds/forward; a public feed has none", async () => {
    const { rules, token, ref } = await sandbox();
    const feedRules = rules.filter((rule) => rule.forward?.path === "/feeds/forward");
    // The feeds of the set, then the refusal route of the catalog feed that the sandbox does not get (shared-only). Every
    // method: Sand answers the methods it does not forward.
    expect(feedRules.map((rule) => [rule.host, rule.path, rule.methods])).toEqual([
      ["pkgs.dev.azure.com", `${BY_NAME}*`, undefined],
      ["pkgs.dev.azure.com", `${BY_ID}*`, undefined],
      ["pkgs.dev.azure.com", "/contoso/build/_packaging/internal/npm/*", undefined],
      ["pkgs.dev.azure.com", "/contoso/other/_packaging/secret/nuget/*", undefined],
      ["pkgs.dev.azure.com", "/contoso/build/_packaging/shared/nuget/*", undefined],
    ]);
    for (const rule of feedRules) {
      expect(rule.headers).toEqual({ authorization: `Bearer ${token}` });
      expect(rule.forward).toEqual({ host: "control.test", scheme: "http", path: "/feeds/forward" });
    }
    // The content hosts of the feeds go out in "deny" and "allow-list".
    expect(cloud.allowHosts.get(ref)).toEqual(["*.blob.core.windows.net"]);
    // No feed has a token in its view.
    const view = await api("GET", `/v1/sandboxes/${(await store.listSandboxes("id-alice"))[0]!.sandboxId}/feeds`);
    expect(JSON.stringify(view.body)).not.toContain(token);
    expect(view.body.feeds.find((feed: { name: string }) => feed.name === "work").rules).toEqual([
      { host: "pkgs.dev.azure.com", path: `${BY_NAME}*`, methods: ["GET", "HEAD"] },
      { host: "pkgs.dev.azure.com", path: `${BY_ID}*`, methods: ["GET", "HEAD"] },
    ]);
    expect(view.body.leftOut.map((item: { name: string }) => item.name)).toEqual(["shared-only"]);
  });

  test("the local proxy sends a feed request to /feeds/forward with the sandbox token, not the header of the sandbox", async () => {
    const { rules, token } = await sandbox();
    const file = { version: 1, control: "http://control.test", rules, forwardHeaders: { host: "x-sand-original-host", target: "x-sand-original-target" } } as never;
    const match = findRule(file, { host: "pkgs.dev.azure.com", scheme: "https", path: `${BY_ID}v3/flat2/contoso.lib/index.json`, method: "GET" })!;
    expect(match.forward?.path).toBe("/feeds/forward");
    const out = outgoing(file, match, "https", "pkgs.dev.azure.com", `${BY_ID}v3/flat2/contoso.lib/index.json`, new Headers({ authorization: "Basic c2FuZDpzdG9sZW4=" }));
    expect(out.url).toBe("http://control.test/feeds/forward");
    expect(out.headers.get("authorization")).toBe(`Bearer ${token}`);
    // A write method goes to the control plane too (it answers 405), not to the feed with no credential.
    expect(findRule(file, { host: "pkgs.dev.azure.com", scheme: "https", path: `${BY_ID}v3/flat2/x`, method: "PUT" })?.forward?.path).toBe("/feeds/forward");
    expect(findRule(file, { host: "pkgs.dev.azure.com", scheme: "https", path: "/contoso/build/_packaging/elsewhere/nuget/v3/index.json", method: "GET" })).toBeNull();
  });

  test("a feed with no credential this control plane serves is left out, with the reason", async () => {
    const { id, rules } = await sandbox();
    // Its prefix is a refusal route: the control plane answers it.
    expect(rules.some((rule) => rule.path === "/contoso/build/_packaging/shared/nuget/*" && rule.forward?.path === "/feeds/forward")).toBe(true);
    expect((await api("GET", `/v1/sandboxes/${id}/feeds`)).body.leftOut).toEqual([{ name: "shared-only", reason: "this control plane has no managed identity or Key Vault for the credential shared secret (a cloud deployment has them)" }]);
    await makeService({ ado: false });
    const other = await sandbox();
    expect(other.rules.filter((rule) => rule.forward?.path === "/feeds/forward").length).toBe(5);
    const noLogin = "this control plane has no Azure DevOps login (SAND_AZURE_DEVOPS_ORGS)";
    expect((await api("GET", `/v1/sandboxes/${other.id}/feeds`)).body.leftOut).toEqual([
      { name: "work", reason: noLogin }, { name: "work-npm", reason: noLogin }, { name: "other-team", reason: noLogin },
      { name: "shared-only", reason: "this control plane has no managed identity or Key Vault for the credential shared secret (a cloud deployment has them)" },
    ]);
  });
});

describe("/feeds/forward", () => {
  test("the service index and the ID paths: the person's login as Bearer, no redirect follow, the answer streamed", async () => {
    await login();
    const { token } = await sandbox();
    const index = await forward(token, "pkgs.dev.azure.com", `${BY_NAME}v3/index.json`);
    expect(index.status).toBe(200);
    expect(((await index.json()) as { resources: { "@id": string }[] }).resources[0]!["@id"]).toContain(BY_ID);
    const versions = await forward(token, "pkgs.dev.azure.com:443", `${BY_ID}v3/flat2/contoso.lib/index.json`);
    expect(await versions.json()).toEqual({ versions: ["1.0.0"] });
    expect(seen.map((item) => [item.url, item.method, item.redirect])).toEqual([
      [`https://pkgs.dev.azure.com${BY_NAME}v3/index.json`, "GET", "manual"],
      [`https://pkgs.dev.azure.com${BY_ID}v3/flat2/contoso.lib/index.json`, "GET", "manual"],
    ]);
    for (const item of seen) {
      expect(item.headers.authorization).toBe(`Bearer ${ADO_ACCESS}`);
      expect(JSON.stringify(item.headers)).not.toContain(token);
      expect(Object.keys(item.headers).some((name) => name.startsWith("x-fake-"))).toBe(false);
    }
    const big = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/big/index.json`);
    expect(await big.text()).toBe("one,two,three");
    expect(big.headers.get("set-cookie")).toBeNull();
    // HEAD: no body.
    const head = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/contoso.lib/index.json`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  test("a 303 to the blob host goes back to the client as it is", async () => {
    await login();
    const { token } = await sandbox();
    const answer = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/contoso.lib/1.0.0/contoso.lib.1.0.0.nupkg`);
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe("https://pkgsprodsu3weu.blob.core.windows.net/b/x.nupkg?sv=1&sig=abc");
    expect(seen.length).toBe(1);
  });

  test("the basic form: any user name, the login as the password", async () => {
    await login();
    const { token } = await sandbox();
    const answer = await forward(token, "pkgs.dev.azure.com", "/contoso/build/_packaging/internal/npm/registry/@contoso%2flib");
    expect(answer.status).toBe(200);
    expect(seen[0]!.headers.authorization).toBe(`Basic ${Buffer.from(`sand:${ADO_ACCESS}`).toString("base64")}`);
  });

  test("the credentials of the sandbox never go to the feed: the API key headers and cookies are removed", async () => {
    await login();
    const { token } = await sandbox();
    const answer = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/contoso.lib/index.json`, {
      headers: { "x-nuget-apikey": "stolen", "x-api-key": "stolen", cookie: "a=stolen", "proxy-authorization": "Basic stolen", "x-forwarded-for": "1.2.3.4", "user-agent": "NuGet" },
    });
    expect(answer.status).toBe(200);
    expect(JSON.stringify(seen[0]!.headers)).not.toContain("stolen");
    expect(seen[0]!.headers["user-agent"]).toBe("NuGet");
  });

  test("refused: a feed that is not in the effective set, with a sand: text and one audit row an hour", async () => {
    await login();
    const { token, id } = await sandbox();
    // Paths of a feed that the catalog does not have, on the host of the feeds.
    for (const path of ["/contoso/build/_packaging/elsewhere/nuget/v3/index.json", "/contoso/build/_packaging/elsewhere/npm/registry/x"]) {
      const answer = await forward(token, "pkgs.dev.azure.com", path);
      expect(answer.status).toBe(403);
      const text = await answer.text();
      expect(text).toStartWith("sand: This sandbox has no package feed for pkgs.dev.azure.com");
      expect(text).toContain("Do not look for a token");
    }
    // A host with no feed at all.
    expect((await forward(token, "evil.example.test", "/x")).status).toBe(403);
    expect(seen).toEqual([]);
    const rows = await audits("feed.refused");
    expect(rows.length).toBe(2);
    expect(rows.every((row) => row.sandboxId === id)).toBe(true);
  });


  test("refused: a method other than GET and HEAD gets Sand's own 405, with one audit row for each method", async () => {
    await login();
    const { token, id } = await sandbox();
    for (const method of ["PUT", "POST", "DELETE", "PATCH", "PUT"]) {
      const answer = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/contoso.lib/index.json`, { method, headers: { "x-nuget-apikey": "secret-key" } });
      expect(answer.status).toBe(405);
      expect(answer.headers.get("allow")).toBe("GET, HEAD");
      const text = await answer.text();
      expect(text).toStartWith(`sand: The feed "work" is read only in Sand: ${method} is not permitted. Publish is not supported yet.`);
      expect(text).not.toMatch(/personal access token|\bPAT\b|nuget\.config|\.npmrc/i);
    }
    expect(seen).toEqual([]);
    const rows = await audits("feed.refused");
    // The second PUT within the hour adds no row.
    expect(rows.map((row) => row.method).sort()).toEqual(["DELETE", "PATCH", "POST", "PUT"]);
    for (const row of rows) {
      expect(row).toMatchObject({ sandboxId: id, owner: "id-alice", feed: "work", reason: "method", path: `${BY_ID}v3/flat2/contoso.lib/index.json` });
      expect(JSON.stringify(row)).not.toContain("secret-key");
    }
  });

  test("refused: a feed of the catalog that the sandbox does not get is answered by Sand (403), not by the feed", async () => {
    await login();
    const { token, id } = await sandbox();
    // shared-only: this control plane has no Key Vault, so the sandbox does not get it; its route is a refusal route.
    for (const method of ["GET", "PUT"]) {
      const answer = await forward(token, "pkgs.dev.azure.com", "/contoso/build/_packaging/shared/nuget/v3/index.json", { method });
      expect(answer.status).toBe(403);
      expect(await answer.text()).toStartWith('sand: This sandbox does not get the package feed "shared-only" (this control plane has no managed identity or Key Vault');
    }
    expect(seen).toEqual([]);
    const rows = await audits("feed.refused");
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ sandboxId: id, owner: "id-alice", feed: "shared-only", reason: "not in the feeds of the sandbox", method: "GET" });
  });

  test("refused: a redirect to a host that the feed does not permit, or not https", async () => {
    await login();
    const { token } = await sandbox();
    const evil = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/evil/1.0.0/evil.1.0.0.nupkg`);
    expect(evil.status).toBe(502);
    expect(evil.headers.get("location")).toBeNull();
    expect(await evil.text()).toContain("(evil.example.test)");
    const plain = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/plain/1.0.0/plain.1.0.0.nupkg`);
    expect(plain.status).toBe(502);
    expect((await audits("feed.refused")).map((row) => row.reason)).toEqual(["redirect"]);
  });

  test("a 401 of the feed (no header) is a 403 with a sand: text and no token detail; a 404 of a reader that is not allowed passes", async () => {
    await login("an-old-login");
    const { token } = await sandbox();
    const refused = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/contoso.lib/index.json`);
    expect(refused.status).toBe(403);
    const text = await refused.text();
    expect(text).toContain('sand: The feed "work" refused the credential');
    expect(text).not.toContain("an-old-login");
    expect(refused.headers.get("www-authenticate")).toBeNull();
    expect((await audits("feed.credential_failed")).map((row) => [row.feed, row.status])).toEqual([["work", 401]]);
    await login();
    const hidden = await forward(token, "pkgs.dev.azure.com", "/contoso/other/_packaging/secret/nuget/v3/index.json");
    expect(hidden.status).toBe(404);
  });

  test("refused: no Azure DevOps login of the owner", async () => {
    const { token } = await sandbox();
    const answer = await forward(token, "pkgs.dev.azure.com", `${BY_ID}v3/flat2/contoso.lib/index.json`);
    expect(answer.status).toBe(403);
    expect(await answer.text()).toContain("sand login azure-devops");
    expect(seen).toEqual([]);
  });

  test("only a sandbox with the credentials outside, with the forward headers, can use the path", async () => {
    await login();
    const { token } = await sandbox();
    expect((await service.fetch(new Request("http://control.test/feeds/forward", { headers: { authorization: "Bearer alice", "x-fake-original-host": "pkgs.dev.azure.com", "x-fake-original-target": "/x" } }))).status).toBe(403);
    expect((await service.fetch(new Request("http://control.test/feeds/forward", { headers: { authorization: `Bearer ${token}` } }))).status).toBe(400);
    expect((await forward(token, "pkgs.dev.azure.com", "//evil.example.test/x")).status).toBe(400);
    expect((await forward(token, "pkgs.dev.azure.com:8443", `${BY_ID}x`)).status).toBe(400);
    expect((await service.fetch(new Request("http://control.test/feeds/other", { headers: { authorization: `Bearer ${token}` } }))).status).toBe(404);
    expect(seen).toEqual([]);
  });
});

describe("the ID paths in the deploy script", () => {
  test("the deploy adds the ID form of each Azure Artifacts feed with a credential", async () => {
    const asked: string[] = [];
    const catalog = JSON.stringify({ work: CATALOG.work, "work-npm": CATALOG["work-npm"], nuget: CATALOG.nuget, org: { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/_packaging/orgfeed/nuget/v3/index.json", credential: { person: "azure-devops" } } });
    const { text, added } = await addFeedIdPaths(catalog, async (url) => {
      asked.push(url);
      return url.includes("/orgfeed") ? { id: FEED_ID, project: null } : { id: FEED_ID, project: { id: PROJECT_ID } };
    });
    expect(asked).toEqual([
      "https://feeds.dev.azure.com/contoso/build/_apis/packaging/feeds/internal?api-version=7.1",
      "https://feeds.dev.azure.com/contoso/build/_apis/packaging/feeds/internal?api-version=7.1",
      "https://feeds.dev.azure.com/contoso/_apis/packaging/feeds/orgfeed?api-version=7.1",
    ]);
    // "work" has its ID path already.
    expect(added).toEqual([`work-npm: /contoso/${PROJECT_ID}/_packaging/${FEED_ID}/npm/`, `org: /contoso/_packaging/${FEED_ID}/nuget/`]);
    expect(parseFeedCatalog(text).get("work-npm")!.prefixes).toEqual(["/contoso/build/_packaging/internal/npm/", `/contoso/${PROJECT_ID}/_packaging/${FEED_ID}/npm/`]);
    const bad = await addFeedIdPaths(catalog, async () => ({ id: "not-an-id" }));
    expect(bad.added).toEqual([]);
    expect(bad.unread.map((gap) => gap.reason)).toContain("/contoso/build/_apis/packaging/feeds/internal gave no feed or project ID");
  });

  test("a read that fails (401 in GitHub Actions): a warning with the path to add, or info if the profile has it", async () => {
    const catalog = JSON.stringify({ work: CATALOG.work, "work-npm": CATALOG["work-npm"], nuget: CATALOG.nuget, org: { kind: "nuget", url: "https://pkgs.dev.azure.com/contoso/_packaging/orgfeed/nuget/v3/index.json", credential: { person: "azure-devops" } } });
    const { text, added, unread } = await addFeedIdPaths(catalog, async (url) => {
      throw new Error(`${new URL(url).pathname} gave HTTP 401`);
    });
    expect(added).toEqual([]);
    expect(JSON.parse(text)).toEqual(JSON.parse(catalog));
    expect(unread).toEqual([
      { name: "work", reason: "/contoso/build/_apis/packaging/feeds/internal gave HTTP 401", url: "https://feeds.dev.azure.com/contoso/build/_apis/packaging/feeds/internal?api-version=7.1", template: "/contoso/<project ID>/_packaging/<feed ID>/nuget/", idPath: BY_ID },
      { name: "work-npm", reason: "/contoso/build/_apis/packaging/feeds/internal gave HTTP 401", url: "https://feeds.dev.azure.com/contoso/build/_apis/packaging/feeds/internal?api-version=7.1", template: "/contoso/<project ID>/_packaging/<feed ID>/npm/" },
      { name: "org", reason: "/contoso/_apis/packaging/feeds/orgfeed gave HTTP 401", url: "https://feeds.dev.azure.com/contoso/_apis/packaging/feeds/orgfeed?api-version=7.1", template: "/contoso/_packaging/<feed ID>/nuget/" },
    ]);
    const messages = feedIdGapMessages(unread);
    expect(messages.map((message) => message.level)).toEqual(["info", "warn", "warn"]);
    expect(messages[0]!.text).toBe(`feed "work": its IDs were not read (/contoso/build/_apis/packaging/feeds/internal gave HTTP 401); "paths" has the ID path ${BY_ID}, so nothing is missing.`);
    expect(messages[1]!.text).toContain('feed "work-npm"');
    expect(messages[1]!.text).toContain('Add to "paths" of "work-npm": "/contoso/<project ID>/_packaging/<feed ID>/npm/"');
    expect(messages[1]!.text).toContain("GET https://feeds.dev.azure.com/contoso/build/_apis/packaging/feeds/internal?api-version=7.1");
    expect(messages[1]!.text).toContain("project.id is <project ID>, id is <feed ID>");
    expect(messages[1]!.text).toContain("401");
    expect(messages[2]!.text).toContain('"/contoso/_packaging/<feed ID>/nuget/"');
    expect(messages[2]!.text).toContain("(id is <feed ID>;");
    // An ID path of another organization, or a name path, is not the ID path of the feed.
    const wrong = JSON.stringify({ work: { ...CATALOG.work, paths: [`/fabrikam/${PROJECT_ID}/_packaging/${FEED_ID}/nuget/`] } });
    expect((await addFeedIdPaths(wrong, async () => { throw new Error("x"); })).unread[0]!.idPath).toBeUndefined();
  });
});
