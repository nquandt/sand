import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessToken, signedInAccount, signInUser, signOutUser, useSignIn } from "../src/client/entra.ts";

// A local copy of the Entra endpoints that the sign-in of `sand` uses.

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
const exp = Math.floor(Date.now() / 1000) + 3600;
const home = mkdtempSync(join(tmpdir(), "sand-entra-"));
const posts: Record<string, string>[] = [];
/** The audiences that need one more approval of the user. */
const needApproval = new Set<string>();
let pending = 1;
let refreshCount = 0;
let server: ReturnType<typeof Bun.serve>;

const tokens = (scope: string) => ({
  access_token: jwt({ aud: scope.split(" ")[0]!.replace(/\/[^/]+$/, ""), scp: scope.split(" ")[0]!.split("/").at(-1), exp }),
  refresh_token: `refresh-${++refreshCount}`,
  id_token: jwt({ preferred_username: "engineer@example.com" }),
});

beforeAll(() => {
  process.env.SAND_ENTRA_STORE = "file";
  delete process.env.SAND_TEST_TOKEN;
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith("/tenant/oauth2/v2.0/")) return new Response("", { status: 404 });
      const name = url.pathname.split("/").pop();
      if (name === "authorize") {
        const back = new URL(url.searchParams.get("redirect_uri")!);
        back.searchParams.set("state", url.searchParams.get("state")!);
        back.searchParams.set("code", `code:${url.searchParams.get("code_challenge")}:${url.searchParams.get("scope")}`);
        return Response.redirect(back.toString());
      }
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      posts.push({ name: name!, ...form });
      if (form.client_id !== "cli") return Response.json({ error: "unauthorized_client" }, { status: 400 });
      if (name === "devicecode") {
        return Response.json({ device_code: `dev:${form.scope}`, user_code: "ABCD", verification_uri: "http://device", expires_in: 60, interval: 0.01 });
      }
      if (form.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        if (pending-- > 0) return Response.json({ error: "authorization_pending" }, { status: 400 });
        const scope = form.device_code!.slice(4);
        needApproval.delete(scope.split("/.default")[0]!);
        return Response.json(tokens(scope));
      }
      if (form.grant_type === "authorization_code") {
        const [, challenge, scope] = form.code!.split(":", 3) as [string, string, string];
        const hash = new Bun.CryptoHasher("sha256").update(form.code_verifier!).digest("base64url");
        if (hash !== challenge) return Response.json({ error: "invalid_grant", error_description: "bad verifier" }, { status: 400 });
        return Response.json(tokens(form.code!.slice(form.code!.indexOf(scope))));
      }
      if (form.grant_type === "refresh_token") {
        const resource = form.scope!.split("/.default")[0]!;
        if (!form.refresh_token!.startsWith("refresh-") || needApproval.has(resource)) {
          return Response.json({ error: "invalid_grant", error_description: "AADSTS65001: no consent\r\nTrace ID: 1" }, { status: 400 });
        }
        return Response.json(tokens(form.scope!));
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    },
  });
  process.env.SAND_ENTRA_AUTHORITY = `http://localhost:${server.port}`;
  useSignIn({ clientId: "cli", tenantId: "tenant", home });
});

afterAll(() => {
  useSignIn(null);
  delete process.env.SAND_ENTRA_AUTHORITY;
  delete process.env.SAND_ENTRA_STORE;
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

const audience = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).aud as string;

test("the device code sign-in gives a token for each audience", async () => {
  expect(await signedInAccount()).toBeNull();
  needApproval.add("api://b");
  const lines: string[] = [];
  const account = await signInUser({ resources: ["api://a", "api://b"], device: true, print: (line) => lines.push(line) });
  expect(account).toBe("engineer@example.com");
  expect(lines[0]).toBe("Open http://device and type the code ABCD");
  // The audience "api://b" needed one more approval, thus there are two codes.
  expect(lines).toEqual([lines[0]!, "One more approval is necessary for api://b.", lines[0]!]);
  expect(await signedInAccount()).toBe("engineer@example.com");
  expect(existsSync(join(home, "entra-refresh"))).toBe(true);

  const before = posts.length;
  expect(audience(await accessToken({ resource: "api://a" }))).toBe("api://a");
  expect(audience(await accessToken({ resource: "api://b" }))).toBe("api://b");
  // The tokens came from the sign-in. No request was necessary.
  expect(posts.length).toBe(before);
});

test("a new audience and a fresh token come from the refresh token", async () => {
  const before = posts.length;
  expect(audience(await accessToken({ resource: "api://c" }))).toBe("api://c");
  expect(audience(await accessToken({ resource: "api://c" }, true))).toBe("api://c");
  const sent = posts.slice(before);
  expect(sent.map((post) => post.grant_type)).toEqual(["refresh_token", "refresh_token"]);
  expect(sent[0]!.scope).toBe("api://c/.default offline_access");
  // Entra gives a new refresh token at each use. The second request used the new one.
  expect(sent[1]!.refresh_token).not.toBe(sent[0]!.refresh_token);
});

test("an environment variable has priority and a refusal tells the engineer what to do", async () => {
  process.env.SAND_TEST_TOKEN = "from-variable";
  expect(await accessToken({ resource: "api://a", variable: "SAND_TEST_TOKEN" })).toBe("from-variable");
  delete process.env.SAND_TEST_TOKEN;
  needApproval.add("api://d");
  const failure = await accessToken({ resource: "api://d" }).catch((error: Error) => error.message);
  expect(failure).toBe('Entra refused the sign-in of sand for api://d; run "sand signin". AADSTS65001: no consent');
});

test("the browser sign-in uses PKCE and the sign-out removes the tokens", async () => {
  await signOutUser();
  expect(await signedInAccount()).toBeNull();
  expect(existsSync(join(home, "entra-refresh"))).toBe(false);
  const account = await signInUser({
    resources: ["api://a"],
    print: () => {},
    // The test is the browser: it follows the redirect to the local server of `sand`.
    open: (url) => void fetch(url),
  });
  expect(account).toBe("engineer@example.com");
  const exchange = posts.at(-1)!;
  expect(exchange.grant_type).toBe("authorization_code");
  expect(exchange.redirect_uri).toMatch(/^http:\/\/localhost:\d+$/);
  expect(audience(await accessToken({ resource: "api://a" }))).toBe("api://a");
});

test("an existing API scope survives sign-in, refresh, and scope-specific token caching", async () => {
  await signOutUser();
  const resource = "api://poc";
  const scope = `${resource}/user_impersonation`;
  try {
    await signInUser({ resources: [resource], scopes: { [resource]: scope }, device: true, print: () => {} });
    const readClaims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
    const signed = readClaims(await accessToken({ resource, scope }));
    expect(signed.aud).toBe(resource);
    expect(signed.scp).toBe("user_impersonation");
    const refreshed = readClaims(await accessToken({ resource, scope }, true));
    expect(refreshed.scp).toBe("user_impersonation");
    expect(posts.at(-1)!.scope).toBe(`${scope} offline_access`);
    const different = readClaims(await accessToken({ resource, scope: `${resource}/other` }));
    expect(different.scp).toBe("other");
    expect(readClaims(await accessToken({ resource, scope })).scp).toBe("user_impersonation");
  } finally {
    await signOutUser();
  }
});
