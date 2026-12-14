import { beforeEach, describe, expect, test } from "bun:test";
import { constants, createPrivateKey, privateEncrypt } from "node:crypto";
import { importJWK, jwtVerify } from "jose";
import { MAX_POLICY_REPOSITORIES, parseAgentSettings, policyRepository, type GitPolicy } from "../src/control/agents.ts";
import {
  appJwt,
  CryptoKeySigner,
  GitAppError,
  GitHubApp,
  KeyVaultSigner,
  NARROW_MS,
  parseKeyVaultKeyId,
} from "../src/control/github-app.ts";

/**
 * The installation tokens of a GitHub App (docs/git.md, "Unattended work"), with no Azure and no GitHub:
 * a local RSA key signs the App JWT, and a fake GitHub API gives the tokens.
 */

const keys = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const signer = new CryptoKeySigner(keys.privateKey);
const publicKey = await importJWK(await crypto.subtle.exportKey("jwk", keys.publicKey), "RS256");

const BLUEPRINT = "d0000000-0000-0000-0000-00000000000d";
const AGENT = "a0000000-0000-0000-0000-0000000000d1";

describe("the App JWT", () => {
  test("the claims and the RS256 signature", async () => {
    const now = new Date("2026-03-01T12:00:00Z");
    const { jwt, expires } = await appJwt("123456", signer, now);
    const seconds = now.getTime() / 1000;
    const { payload, protectedHeader } = await jwtVerify(jwt, publicKey, { currentDate: now, algorithms: ["RS256"] });
    expect(protectedHeader).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({ iss: "123456", iat: seconds - 60, exp: seconds + 9 * 60 });
    expect(expires).toBe(seconds + 9 * 60);
    // The client ID of the App is also a valid "iss".
    const byClient = await appJwt("Iv23liExample", signer, now);
    expect((await jwtVerify(byClient.jwt, publicKey, { currentDate: now })).payload.iss).toBe("Iv23liExample");
    expect(appJwt("12 34", signer, now)).rejects.toThrow("App ID");
  });

  test("Key Vault signs the SHA-256 digest; the key never leaves Key Vault", async () => {
    const pem = (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer;
    const vaultKey = createPrivateKey({ key: Buffer.from(pem), format: "der", type: "pkcs8" });
    const keyId = "https://vault.example.test/keys/github-app/0123456789abcdef0123456789abcdef";
    const requests: { url: string; authorization: string; body: { alg: string; value: string } }[] = [];
    // The fake Key Vault: RS256 of a digest is PKCS #1 v1.5 of the DigestInfo of SHA-256.
    const keyVault = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization")!, body });
      const digestInfo = Buffer.concat([Buffer.from("3031300d060960864801650304020105000420", "hex"), Buffer.from(body.value, "base64url")]);
      const signature = privateEncrypt({ key: vaultKey, padding: constants.RSA_PKCS1_PADDING }, digestInfo);
      return Response.json({ kid: keyId, value: signature.toString("base64url") });
    }) as typeof fetch;
    const vault = new KeyVaultSigner({ keyId, token: async () => "vault-token", fetch: keyVault });
    const now = new Date("2026-03-01T12:00:00Z");
    const { jwt } = await appJwt("42", vault, now);
    expect((await jwtVerify(jwt, publicKey, { currentDate: now })).payload.iss).toBe("42");

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`${keyId}/sign?api-version=7.4`);
    expect(requests[0]!.authorization).toBe("Bearer vault-token");
    expect(requests[0]!.body.alg).toBe("RS256");
    const input = jwt.split(".").slice(0, 2).join(".");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
    expect(requests[0]!.body.value).toBe(Buffer.from(digest).toString("base64url"));

    // A refusal of Key Vault: 502, with the error code only.
    const refused = new KeyVaultSigner({
      keyId,
      token: async () => "vault-token",
      fetch: (async () => Response.json({ error: { code: "Forbidden", message: "no role" } }, { status: 403 })) as unknown as typeof fetch,
    });
    const error = await refused.sign(new Uint8Array([1])).catch((caught) => caught);
    expect(error).toBeInstanceOf(GitAppError);
    expect(error.status).toBe(502);
    expect(error.message).toBe("Key Vault refused to sign: HTTP 403 Forbidden");
  });

  test("the Key Vault key identifier", () => {
    expect(parseKeyVaultKeyId("https://v.vault.azure.net/keys/app/0123456789abcdef0123456789abcdef")).toBe(
      "https://v.vault.azure.net/keys/app/0123456789abcdef0123456789abcdef",
    );
    expect(parseKeyVaultKeyId("https://v.vault.azure.net/keys/app/")).toBe("https://v.vault.azure.net/keys/app");
    expect(() => parseKeyVaultKeyId("http://v.vault.azure.net/keys/app")).toThrow("https://");
    expect(() => parseKeyVaultKeyId("https://v.vault.azure.net/secrets/app")).toThrow("https://");
    expect(() => parseKeyVaultKeyId("https://v.vault.azure.net/keys/app?x=1")).toThrow("https://");
    expect(() => parseKeyVaultKeyId("not a url")).toThrow("not a URL");
  });
});

describe("the Git policy of an identity", () => {
  const parse = (git: unknown) =>
    parseAgentSettings(JSON.stringify({ blueprints: { dev: BLUEPRINT }, identities: [{ name: "a", blueprint: "dev", clientId: AGENT, users: ["*"], git }] }));

  test("the format and the default access", () => {
    expect(parse(undefined).identities[0]!.git).toBeUndefined();
    const policy = parse({ "github.com": { repositories: ["Org/Repo", "org/other.git"] } }).identities[0]!.git!["github.com"]![0]!;
    expect(policy).toEqual({ repositories: ["Org/Repo", "org/other"], access: "read" });
    expect(parse({ "github.com": { repositories: ["org/x"], access: "write" } }).identities[0]!.git!["github.com"]![0]!.access).toBe("write");
  });

  test("errors", () => {
    const one = (policy: unknown) => () => parse({ "github.com": policy });
    expect(() => parse([])).toThrow('"git" of "a"');
    expect(() => parse({ "GitHub.com": { repositories: ["o/r"] } })).toThrow("DNS name");
    expect(one({ repositories: [] })).toThrow("1 to 100");
    expect(one({ repositories: "o/r" })).toThrow("1 to 100");
    expect(one({ repositories: Array.from({ length: MAX_POLICY_REPOSITORIES + 1 }, (_, i) => `o/r${i}`) })).toThrow("1 to 100");
    for (const bad of ["o/*", "*", "o", "o/r/x", "o/", "/r", "o/..", "-o/r", "o/r r", 7]) {
      expect(one({ repositories: [bad] })).toThrow("not a repository name");
    }
    expect(one({ repositories: ["o/r", "O/R.git"] })).toThrow("two times");
    expect(one({ repositories: ["o/r"], access: "admin" })).toThrow('"read" or "write"');
    expect(one({ repositories: ["o/r"], branches: ["main"] })).toThrow('unknown key "branches"');
  });

  test("the comparison of names", () => {
    const policy: GitPolicy = { repositories: ["Org/Repo"], access: "read" };
    expect(policyRepository(policy, "org/repo.git")).toBe("Org/Repo");
    expect(policyRepository(policy, "ORG/REPO")).toBe("Org/Repo");
    expect(policyRepository(policy, "org/repo2")).toBeNull();
    expect(policyRepository(policy, "org/repo/x")).toBeNull();
    expect(policyRepository(policy, "other/repo")).toBeNull();
  });
});

/** The App part of the GitHub API. It checks the App JWT with the public key. */
class FakeGitHubApi {
  tokenRequests: { installation: string; body: { repositories: string[]; permissions: Record<string, string> } }[] = [];
  lookups = 0;
  count = 0;
  /** Each request waits for this promise when it is set; `entered` resolves at the first request that waits. */
  hold: { entered: PromiseWithResolvers<void>; release: Promise<void> } | null = null;
  refuse: number | null = null;
  installations: Record<string, number> = { org: 7, other: 8 };
  /** The repositories of an installation, by owner (lower case). Not there: all repositories of the owner. */
  installed: Record<string, string[]> = {};
  /** The App ID ("iss") of each token request. */
  issuers: string[] = [];

  constructor(private readonly clock: () => Date) {}

  readonly fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toStartWith("Bearer ");
    const { payload } = await jwtVerify(headers.get("authorization")!.slice(7), publicKey, { currentDate: this.clock(), algorithms: ["RS256"] });
    if (this.hold) {
      this.hold.entered.resolve();
      await this.hold.release;
    }
    const lookup = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(url.pathname);
    if (lookup && init?.method === "GET") {
      this.lookups += 1;
      const id = this.installations[lookup[1]!.toLowerCase()];
      return id ? Response.json({ id }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    const made = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (made && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as FakeGitHubApi["tokenRequests"][number]["body"];
      this.tokenRequests.push({ installation: made[1]!, body });
      this.issuers.push(String(payload.iss));
      if (this.refuse) return Response.json({ message: "There is at least one repository that does not exist" }, { status: this.refuse });
      // As GitHub: 422 if one repository is not in the installation.
      const owner = Object.keys(this.installations).find((name) => String(this.installations[name]) === made[1]);
      const only = owner ? this.installed[owner] : undefined;
      if (only && !body.repositories.every((name) => only.includes(name.toLowerCase()))) {
        return Response.json({ message: "There is at least one repository that does not exist or is not accessible" }, { status: 422 });
      }
      this.count += 1;
      return Response.json(
        { token: `ghs_test${this.count}`, expires_at: new Date(this.clock().getTime() + 3600 * 1000).toISOString() },
        { status: 201 },
      );
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
}

describe("the installation tokens", () => {
  let clock: Date;
  let github: FakeGitHubApi;
  let app: GitHubApp;
  const policy: GitPolicy = { repositories: ["org/repo", "Org/docs", "other/lib"], access: "read" };

  beforeEach(() => {
    clock = new Date("2026-03-01T12:00:00Z");
    github = new FakeGitHubApi(() => clock);
    app = new GitHubApp({ appId: "99", signer, api: "https://api.github.test", fetch: github.fetch, now: () => clock });
  });

  test("the token request has only the repositories of the policy for that owner, and the access", async () => {
    const token = await app.token("agent-a", "org/repo.git", policy);
    expect(token).toEqual({ token: "ghs_test1", expiresAt: clock.getTime() + 3600 * 1000, installationId: 7 });
    expect(github.tokenRequests).toEqual([{ installation: "7", body: { repositories: ["repo", "docs"], permissions: { contents: "read" } } }]);
    await app.token("agent-w", "org/repo", { repositories: ["org/repo"], access: "write" });
    expect(github.tokenRequests[1]!.body).toEqual({ repositories: ["repo"], permissions: { contents: "write" } });
    // The form of the header is that of the user token.
    expect(await app.authorization("agent-a", "org/repo", policy)).toBe(`Basic ${Buffer.from("x-access-token:ghs_test1").toString("base64")}`);
  });

  test("two policies of one identity for the same App and owner have separate tokens", async () => {
    const first: GitPolicy = { repositories: ["org/repo"], access: "write" };
    const second: GitPolicy = { repositories: ["org/docs"], access: "write" };
    const third: GitPolicy = { repositories: ["org/lib"], access: "read" };
    expect((await app.token("agent-a", "org/repo", first)).token).toBe("ghs_test1");
    expect((await app.token("agent-a", "org/docs", second)).token).toBe("ghs_test2");
    expect((await app.token("agent-a", "org/lib", third)).token).toBe("ghs_test3");
    // Each token request has only the repositories of its own policy.
    expect(github.tokenRequests.map((request) => request.body)).toEqual([
      { repositories: ["repo"], permissions: { contents: "write" } },
      { repositories: ["docs"], permissions: { contents: "write" } },
      { repositories: ["lib"], permissions: { contents: "read" } },
    ]);
    // Each policy gets its own token again from the memory.
    expect((await app.token("agent-a", "org/repo", first)).token).toBe("ghs_test1");
    expect((await app.token("agent-a", "org/docs", second)).token).toBe("ghs_test2");
    expect(github.tokenRequests).toHaveLength(3);
  });

  test("the cache: one token for each identity, owner and policy, renewed 5 minutes before its end", async () => {
    expect((await app.token("agent-a", "org/repo", policy)).token).toBe("ghs_test1");
    expect((await app.token("agent-a", "ORG/docs", policy)).token).toBe("ghs_test1");
    expect(github.tokenRequests).toHaveLength(1);
    // A different identity, owner or policy gets a different token.
    expect((await app.token("agent-b", "org/repo", policy)).token).toBe("ghs_test2");
    expect((await app.token("agent-a", "other/lib", policy)).token).toBe("ghs_test3");
    expect((await app.token("agent-a", "org/repo", { ...policy, access: "write" })).token).toBe("ghs_test4");

    clock = new Date(clock.getTime() + 54 * 60 * 1000);
    expect((await app.token("agent-a", "org/repo", policy)).token).toBe("ghs_test1");
    clock = new Date(clock.getTime() + 2 * 60 * 1000);
    expect((await app.token("agent-a", "org/repo", policy)).token).toBe("ghs_test5");
  });

  test("requests at the same time make one token request", async () => {
    const release = Promise.withResolvers<void>();
    github.hold = { entered: Promise.withResolvers<void>(), release: release.promise };
    const asked = Promise.all(Array.from({ length: 5 }, () => app.token("agent-a", "org/repo", policy)));
    // The five calls start before the first request to GitHub ends: it waits until it is held.
    await github.hold.entered.promise;
    release.resolve();
    const tokens = await asked;
    expect(new Set(tokens.map((item) => item.token))).toEqual(new Set(["ghs_test1"]));
    expect(github.lookups).toBe(1);
    expect(github.tokenRequests).toHaveLength(1);
  });

  test("errors of GitHub have no token detail, and the next request tries again", async () => {
    const error = await app.token("agent-a", "nobody/repo", { repositories: ["nobody/repo"], access: "read" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(GitAppError);
    expect(error.status).toBe(403);
    expect(error.message).toBe("the GitHub App is not installed on nobody/repo (HTTP 404)");

    for (const status of [401, 403, 422]) {
      github.refuse = status;
      const refused = await app.token("agent-a", "org/repo", policy).catch((caught) => caught);
      expect(refused.message).toBe(`GitHub refused the installation token for org/repo (HTTP ${status})`);
    }
    github.refuse = null;
    expect((await app.token("agent-a", "org/repo", policy)).token).toBe("ghs_test1");
    // A repository that is not in the policy gets no token request.
    const before = github.tokenRequests.length;
    expect(app.token("agent-a", "third/repo", policy)).rejects.toThrow("not in the policy");
    expect(app.token("agent-a", "org/notinpolicy", policy)).rejects.toThrow("not in the policy");
    expect(github.tokenRequests).toHaveLength(before);
  });

  test("one repository that GitHub refuses does not stop the other repositories of the owner", async () => {
    github.installed = { org: ["repo", "docs"] };
    const wide: GitPolicy = { repositories: ["org/repo", "org/gone", "org/docs"], access: "read" };
    expect((await app.token("agent-a", "org/repo", wide)).token).toBe("ghs_test1");
    // First all policy repositories of the owner (422), then only the requested repository.
    expect(github.tokenRequests.map((item) => item.body.repositories)).toEqual([["repo", "gone", "docs"], ["repo"]]);
    // The token for one repository stays in the memory, and there is no new request for all repositories.
    expect((await app.token("agent-a", "org/repo", wide)).token).toBe("ghs_test1");
    expect((await app.token("agent-a", "org/docs", wide)).token).toBe("ghs_test2");
    expect(github.tokenRequests.map((item) => item.body.repositories).slice(2)).toEqual([["docs"]]);
    // The bad repository gets the refusal of GitHub.
    const error = await app.token("agent-a", "org/gone", wide).catch((caught) => caught);
    expect(error).toBeInstanceOf(GitAppError);
    expect(error.message).toBe("GitHub refused the installation token for org/gone (HTTP 422)");

    // After NARROW_MS, the control plane tries all repositories again (for example, after the administrator added "gone").
    github.installed = {};
    clock = new Date(clock.getTime() + NARROW_MS + 1000);
    const before = github.tokenRequests.length;
    expect((await app.token("agent-a", "org/docs", wide)).token).toBe("ghs_test3");
    expect(github.tokenRequests.slice(before).map((item) => item.body.repositories)).toEqual([["repo", "gone", "docs"]]);
    expect((await app.token("agent-a", "org/gone", wide)).token).toBe("ghs_test3");

    // A different error of GitHub (403) is not a reason for a token with one repository.
    github.refuse = 403;
    const refused = await app.token("agent-b", "org/repo", wide).catch((caught) => caught);
    expect(refused.message).toBe("GitHub refused the installation token for org/repo (HTTP 403)");
    expect(github.tokenRequests.at(-1)!.body.repositories).toEqual(["repo", "gone", "docs"]);
  });

  test("a token that the Git host refused goes out of the memory", async () => {
    const first = await app.authorization("agent-a", "org/repo", policy);
    expect(await app.authorization("agent-a", "org/repo", policy)).toBe(first);
    // A different header removes nothing.
    await app.refused(`Basic ${Buffer.from("x-access-token:ghs_other").toString("base64")}`);
    expect(await app.authorization("agent-a", "org/docs", policy)).toBe(first);
    expect(github.tokenRequests).toHaveLength(1);

    await app.refused(first);
    const second = await app.authorization("agent-a", "org/repo", policy);
    expect(second).not.toBe(first);
    expect(github.tokenRequests).toHaveLength(2);
  });

  test("each App has its own JWT and its own tokens", async () => {
    const other = new GitHubApp({ appId: "100", signer, api: "https://api.github.test", fetch: github.fetch, now: () => clock });
    // The same identity, repository and policy, with two Apps: two token requests, two tokens.
    const a = await app.token("agent-a", "org/repo", policy);
    const b = await other.token("agent-a", "org/repo", policy);
    expect([a.token, b.token]).toEqual(["ghs_test1", "ghs_test2"]);
    expect(github.issuers).toEqual(["99", "100"]);
    expect((await app.token("agent-a", "org/repo", policy)).token).toBe("ghs_test1");
    expect((await other.token("agent-a", "org/repo", policy)).token).toBe("ghs_test2");
    // A refusal of the token of one App does not remove the token of the other App.
    await other.refused(await app.authorization("agent-a", "org/repo", policy));
    expect((await other.token("agent-a", "org/repo", policy)).token).toBe("ghs_test2");
    expect(github.tokenRequests).toHaveLength(2);
  });
});

describe("the named GitHub Apps of the settings", () => {
  const KEY = "https://vault.example.test/keys/team-a/0123456789abcdef0123456789abcdef";
  const identity = (git?: unknown) => ({ name: "a", blueprint: "dev", clientId: AGENT, users: ["*"], ...(git ? { git } : {}) });
  const settings = (gitApps: unknown, git?: unknown) =>
    JSON.stringify({ blueprints: { dev: BLUEPRINT }, gitApps, identities: [identity(git)] });

  test("the format", () => {
    const parsed = parseAgentSettings(
      settings(
        { "team-a": { host: "github.com", appId: "123", key: `${KEY}/` }, "read-all": { host: "github.com", appId: "Iv23liExample", key: KEY } },
        { "github.com": { app: "team-a", repositories: ["org/repo"], access: "write" } },
      ),
    );
    expect(parsed.gitApps).toEqual({
      "team-a": { host: "github.com", appId: "123", key: KEY },
      "read-all": { host: "github.com", appId: "Iv23liExample", key: KEY },
    });
    // One policy object is the same as a list with one policy.
    expect(parsed.identities[0]!.git!["github.com"]).toEqual([{ app: "team-a", repositories: ["org/repo"], access: "write" }]);
    // No "app": the default App of the deployment. No "gitApps": an empty table.
    const plain = parseAgentSettings(JSON.stringify({ blueprints: { dev: BLUEPRINT }, identities: [identity({ "github.com": { repositories: ["o/r"] } })] }));
    expect(plain.gitApps).toEqual({});
    expect(plain.identities[0]!.git!["github.com"]![0]!.app).toBeUndefined();
    // The settings that the deploy script writes again are valid.
    expect(parseAgentSettings(JSON.stringify(parsed))).toEqual(parsed);
  });

  test("a list of policies for one host", () => {
    const apps = {
      "team-a": { host: "github.com", appId: "123", key: KEY },
      "read-all": { host: "github.com", appId: "124", key: KEY },
    };
    const list: GitPolicy[] = [
      { app: "team-a", repositories: ["org/repo"], access: "write" },
      { app: "read-all", repositories: ["org/docs", "Org/Other"], access: "read" },
    ];
    const parsed = parseAgentSettings(settings(apps, { "github.com": list }));
    expect(parsed.identities[0]!.git!["github.com"]).toEqual(list);
    expect(parseAgentSettings(JSON.stringify(parsed))).toEqual(parsed);
    const bad = (value: unknown) => () => parseAgentSettings(settings(apps, { "github.com": value }));
    // A repository is in one policy at most: no difference of case, ".git" is ignored.
    expect(bad([list[0], { app: "read-all", repositories: ["ORG/Repo.git"] }])).toThrow("more than one policy");
    expect(bad([{ repositories: ["o/r"] }, { repositories: ["o/r"], access: "write" }])).toThrow("more than one policy");
    // The checks of one policy apply to each entry.
    expect(bad([list[0], { app: "nobody", repositories: ["o/x"] }])).toThrow('must be the name of a credential in "gitApps"');
    expect(bad([list[0], { repositories: ["o/*"] }])).toThrow("no wildcards");
    expect(bad([list[0], { repositories: ["o/x"], other: 1 }])).toThrow('unknown key "other"');
    expect(bad([list[0], "x"])).toThrow("must be an object");
    // 1 to 10 policies.
    expect(bad([])).toThrow("1 to 10 policies");
    const many = (count: number) => Array.from({ length: count }, (_, index) => ({ repositories: [`o/r${index}`] }));
    expect(bad(many(11))).toThrow("1 to 10 policies");
    expect(bad(many(10))).not.toThrow();
  });

  test("errors", () => {
    const good ={ host: "github.com", appId: "123", key: KEY };
    const apps = (value: unknown) => () => parseAgentSettings(settings(value));
    expect(apps([])).toThrow('"gitApps" must be an object');
    expect(apps({ "Team-A": good })).toThrow("lower-case letters");
    expect(apps({ "team_a": good })).toThrow("lower-case letters");
    expect(apps({ default: good })).toThrow("default App");
    expect(apps({ a: "x" })).toThrow('the App "a" must be an object');
    expect(apps({ a: { ...good, secret: "x" } })).toThrow('unknown key "secret"');
    expect(apps({ a: { ...good, host: "GitHub.com" } })).toThrow('"host" of the App "a"');
    expect(apps({ a: { ...good, host: undefined } })).toThrow('"host" of the App "a"');
    expect(apps({ a: { ...good, appId: "12 3" } })).toThrow('"appId" of the App "a"');
    expect(apps({ a: { ...good, appId: 123 } })).toThrow('"appId" of the App "a"');
    expect(apps({ a: { ...good, key: "https://vault.example.test/secrets/x" } })).toThrow('"key" of the App "a"');
    expect(apps({ a: { ...good, key: undefined } })).toThrow('"key" of the App "a"');
    // JSON.parse keeps only one of two equal keys: the check reads the text.
    const twice = `{"blueprints": {"dev": "${BLUEPRINT}"}, "identities": [], "gitApps": {"a": ${JSON.stringify(good)}, "b": {}, "a": ${JSON.stringify(good)}}}`;
    expect(() => parseAgentSettings(twice)).toThrow('the App "a" two times');
    // The same name in a different object is not a duplicate.
    const nested = `{"gitApps": {"a": ${JSON.stringify(good)}}, "blueprints": {"dev": "${BLUEPRINT}", "a": "${BLUEPRINT}"}, "identities": [{"name": "x\\"a"}], "a": 1}`;
    expect(() => parseAgentSettings(nested)).toThrow('the identity name "x"a"');

    // A policy can name only an App of the table, and of the same host.
    const policy = (git: unknown) => () => parseAgentSettings(settings({ a: good, e: { ...good, host: "ghe.example.test" } }, git));
    expect(policy({ "github.com": { app: "b", repositories: ["o/r"] } })).toThrow('must be the name of a credential in "gitApps"');
    expect(policy({ "github.com": { app: 7, repositories: ["o/r"] } })).toThrow('must be the name of a credential in "gitApps"');
    expect(policy({ "github.com": { app: "constructor", repositories: ["o/r"] } })).toThrow('must be the name of a credential in "gitApps"');
    expect(policy({ "github.com": { app: "e", repositories: ["o/r"] } })).toThrow('names the App "e" of the host ghe.example.test');
    expect(policy({ "github.com": { app: "a", repositories: ["o/r"] }, "ghe.example.test": { app: "e", repositories: ["o/r"] } })).not.toThrow();
    // With no table, a policy with "app" is not valid.
    expect(() =>
      parseAgentSettings(JSON.stringify({ blueprints: { dev: BLUEPRINT }, identities: [identity({ "github.com": { app: "a", repositories: ["o/r"] } })] })),
    ).toThrow('must be the name of a credential in "gitApps"');
  });
});
