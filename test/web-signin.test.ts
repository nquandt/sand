// The Entra sign-in of the web app (packages/client-core/src/signin.ts), with a fake Entra token endpoint.
import { describe, expect, test } from "bun:test";
import { HttpApi } from "@sand/client-core/http.ts";
import { EntraSignIn, SignInError, type SignInEnv } from "@sand/client-core/signin.ts";
import { Changes } from "./changes.ts";

const CONFIG = { tenantId: "t1", clientId: "c1", scope: "api://api1/sand.use" };
const REDIRECT = "https://sand.example.com/app/";

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, v); }
  removeItem(k: string) { this.map.delete(k); }
}

function setup(answers: Array<{ status?: number; body: unknown }> = []) {
  const storage = new MemoryStorage();
  const requests: Array<{ url: string; form: URLSearchParams }> = [];
  const pages: string[] = [];
  /** Each page that the sign-in goes to. */
  const changes = new Changes();
  let now = 1_000_000;
  const env: SignInEnv = {
    storage,
    redirectUri: REDIRECT,
    now: () => now,
    navigate: (url) => void (pages.push(url), changes.bump()),
    fetch: async (url, init) => {
      requests.push({ url, form: new URLSearchParams(init.body as URLSearchParams) });
      const next = answers.shift() ?? { status: 500, body: {} };
      return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
    },
  };
  return { sign: new EntraSignIn(CONFIG, env), storage, requests, pages, changes, tick: (ms: number) => { now += ms; } };
}

/** Starts a sign-in and gives the state that Entra sends back. */
async function begin(s: ReturnType<typeof setup>): Promise<{ state: string; challenge: string }> {
  const before = s.pages.length;
  void s.sign.start();
  // The start computes the challenge (async), then goes to the authorize page.
  await s.changes.when(() => s.pages.length > before);
  const url = new URL(s.pages.at(-1)!);
  return { state: url.searchParams.get("state")!, challenge: url.searchParams.get("code_challenge")! };
}

describe("EntraSignIn", () => {
  test("start: the authorize address has the client, the redirect, the scope, and an S256 challenge", async () => {
    const s = setup();
    await begin(s);
    const url = new URL(s.pages[0]!);
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/t1/oauth2/v2.0/authorize");
    expect(url.searchParams.get("client_id")).toBe("c1");
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("scope")).toBe("api://api1/sand.use offline_access openid profile");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(s.sign.signedIn).toBe(false);
  });

  test("complete: the code and the verifier go to the token endpoint; the challenge agrees with the verifier", async () => {
    const s = setup([{ body: { access_token: "a1", refresh_token: "r1", expires_in: 3600 } }]);
    const { state, challenge } = await begin(s);
    expect(await s.sign.complete(`?code=k1&state=${state}`)).toBe(true);
    const form = s.requests[0]!.form;
    expect(s.requests[0]!.url).toBe("https://login.microsoftonline.com/t1/oauth2/v2.0/token");
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("k1");
    expect(form.get("redirect_uri")).toBe(REDIRECT);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier")!)));
    expect(Buffer.from(digest).toString("base64url")).toBe(challenge);
    expect(await s.sign.token()).toBe("a1");
    expect(s.sign.signedIn).toBe(true);
  });

  test("complete: no answer in the query gives false; a wrong state, an error, or an old request gives SignInError", async () => {
    const s = setup();
    expect(await s.sign.complete("?x=1")).toBe(false);
    await begin(s);
    await expect(s.sign.complete("?code=k1&state=wrong")).rejects.toThrow(SignInError);
    await expect(s.sign.complete("?error=access_denied&error_description=no")).rejects.toThrow("no");
    const { state } = await begin(s);
    s.tick(16 * 60_000);
    await expect(s.sign.complete(`?code=k1&state=${state}`)).rejects.toThrow("too old");
    expect(s.requests).toHaveLength(0);
  });

  test("token: a refresh before the expiry; parallel callers share one refresh; the old refresh token stays", async () => {
    const s = setup([
      { body: { access_token: "a1", refresh_token: "r1", expires_in: 3600 } },
      { body: { access_token: "a2", expires_in: 3600 } },
    ]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);
    s.tick(3600_000 - 30_000);
    const [one, two] = await Promise.all([s.sign.token(), s.sign.token()]);
    expect([one, two]).toEqual(["a2", "a2"]);
    expect(s.requests).toHaveLength(2);
    expect(s.requests[1]!.form.get("grant_type")).toBe("refresh_token");
    expect(s.requests[1]!.form.get("refresh_token")).toBe("r1");
    expect(JSON.parse(s.storage.getItem("sand.web.sign")!).refresh).toBe("r1");
  });

  test("token: a refused refresh removes the tokens and gives null (a new sign-in)", async () => {
    const s = setup([
      { body: { access_token: "a1", refresh_token: "r1", expires_in: 60 } },
      { status: 400, body: { error: "invalid_grant" } },
    ]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);
    expect(await s.sign.token()).toBeNull();
    expect(s.sign.signedIn).toBe(false);
  });

  test("tokenFor: redeems the shared refresh token for another scope and saves a replacement", async () => {
    const s = setup([
      { body: { access_token: "planner-a1", refresh_token: "r1", expires_in: 3600 } },
      { body: { access_token: "sand-a1", refresh_token: "r2", expires_in: 3600 } },
    ]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);

    expect(await s.sign.tokenFor("api://sand/sand.use")).toBe("sand-a1");
    expect(s.requests[1]!.url).toBe("https://login.microsoftonline.com/t1/oauth2/v2.0/token");
    expect(s.requests[1]!.form.get("grant_type")).toBe("refresh_token");
    expect(s.requests[1]!.form.get("refresh_token")).toBe("r1");
    expect(s.requests[1]!.form.get("scope")).toBe("api://sand/sand.use offline_access");
    expect(JSON.parse(s.storage.getItem("sand.web.sign")!)).toMatchObject({ access: "planner-a1", refresh: "r2" });
    expect(JSON.parse(s.storage.getItem(`sand.web.sign.scope.${encodeURIComponent("api://sand/sand.use")}`)!)).toMatchObject({ access: "sand-a1" });
    expect(s.storage.getItem(`sand.web.sign.scope.${encodeURIComponent("api://sand/sand.use")}`)).not.toContain("r2");
  });

  test("tokenFor: returns a fresh cached token without another refresh", async () => {
    const s = setup([
      { body: { access_token: "planner-a1", refresh_token: "r1", expires_in: 3600 } },
      { body: { access_token: "sand-a1", expires_in: 3600 } },
    ]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);

    expect(await s.sign.tokenFor("api://sand/sand.use")).toBe("sand-a1");
    expect(await s.sign.tokenFor("api://sand/sand.use")).toBe("sand-a1");
    expect(s.requests).toHaveLength(2);
  });

  test("tokenFor: a refused resource refresh keeps the primary sign-in", async () => {
    const s = setup([
      { body: { access_token: "planner-a1", refresh_token: "r1", expires_in: 3600 } },
      { status: 400, body: { error: "consent_required" } },
    ]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);
    const primary = s.storage.getItem("sand.web.sign");

    expect(await s.sign.tokenFor("api://sand/sand.use")).toBeNull();
    expect(s.sign.signedIn).toBe(true);
    expect(s.storage.getItem("sand.web.sign")).toBe(primary);
  });

  test("tokenFor: concurrent requests for one scope share a refresh", async () => {
    const s = setup([
      { body: { access_token: "planner-a1", refresh_token: "r1", expires_in: 3600 } },
      { body: { access_token: "sand-a1", expires_in: 3600 } },
    ]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);

    expect(await Promise.all([
      s.sign.tokenFor("api://sand/sand.use"),
      s.sign.tokenFor("api://sand/sand.use"),
    ])).toEqual(["sand-a1", "sand-a1"]);
    expect(s.requests).toHaveLength(2);
  });

  test("signOut: removes cached tokens for additional scopes", async () => {
    const s = setup([
      { body: { access_token: "planner-a1", refresh_token: "r1", expires_in: 3600 } },
      { body: { access_token: "sand-a1", expires_in: 3600 } },
    ]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);
    const key = `sand.web.sign.scope.${encodeURIComponent("api://sand/sand.use")}`;
    await s.sign.tokenFor("api://sand/sand.use");

    s.sign.signOut();

    expect(s.storage.getItem(key)).toBeNull();
    expect(s.storage.getItem("sand.web.sign.scopes")).toBeNull();
  });

  test("restart: a new sign-in, but not two in two minutes (no redirect loop)", async () => {
    const s = setup([{ body: { access_token: "a1", refresh_token: "r1", expires_in: 3600 } }]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);
    const pages = s.pages.length;
    expect(s.sign.restart()).toBe(true);
    await s.changes.when(() => s.pages.length > pages);
    expect(s.pages.length).toBe(pages + 1);
    expect(s.sign.signedIn).toBe(false);
    s.tick(60_000);
    expect(s.sign.restart()).toBe(false);
    s.tick(61_000);
    expect(s.sign.restart()).toBe(true);
  });

  test("signOut: removes the tokens and goes to the logout page, which comes back to the app", async () => {
    const s = setup([{ body: { access_token: "a1", refresh_token: "r1", expires_in: 3600 } }]);
    const { state } = await begin(s);
    await s.sign.complete(`?code=k1&state=${state}`);
    s.sign.signOut();
    const url = new URL(s.pages.at(-1)!);
    expect(url.pathname).toBe("/t1/oauth2/v2.0/logout");
    expect(url.searchParams.get("post_logout_redirect_uri")).toBe(REDIRECT);
    expect(s.sign.signedIn).toBe(false);
  });
});

describe("HttpApi and the sign-in", () => {
  test("a 401 answer calls onUnauthorized; a 403 answer does not", async () => {
    let calls = 0;
    let status = 401;
    const api = new HttpApi({
      baseUrl: "http://cp.test",
      token: async () => "t",
      onUnauthorized: () => { calls++; },
      fetch: async () => new Response(JSON.stringify({ error: { code: "x", message: "no" } }), { status }),
    });
    await expect(api.listSessions({})).rejects.toThrow();
    expect(calls).toBe(1);
    status = 403;
    await expect(api.listSessions({})).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
