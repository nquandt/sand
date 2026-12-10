import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBundledModels } from "@oh-my-pi/pi-catalog";
import { OmpGateway } from "../src/control/gateway.ts";
import type { User } from "../src/control/store.ts";
import { OmpProvider } from "../src/control/providers/omp.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

// The OMP library writes its logs below the home directory. Keep the test out of the real one.
const home = mkdtempSync(join(tmpdir(), "sand-gateway-"));
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeAll(() => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});
afterAll(() => {
  process.env.HOME = saved.HOME;
  process.env.USERPROFILE = saved.USERPROFILE;
});

const TEN_YEARS = 10 * 365 * 24 * 60 * 60 * 1000;

test("the gateway adds the login of the engineer and keeps the sandbox token out", async () => {
  const sent: { url: string; authorization: string | null; headers: Record<string, string>; body: string }[] = [];
  const provider = async (...args: Parameters<typeof fetch>) => {
    const request = new Request(args[0] as string, args[1]);
    const headers = Object.fromEntries(request.headers);
    sent.push({ url: request.url, authorization: request.headers.get("authorization"), headers, body: await request.text() });
    // The library asks the provider for a stream.
    const chunk = (delta: object, finish: string | null) => {
      const choices = [{ index: 0, delta, finish_reason: finish }];
      // The last chunk has the token counts, as a real provider gives them.
      const usage = finish ? { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } : undefined;
      return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices, usage })}\n\n`;
    };
    const text = chunk({ role: "assistant", content: "hello" }, null) + chunk({}, "stop") + "data: [DONE]\n\n";
    return new Response(text, { headers: { "content-type": "text/event-stream" } });
  };

  const users: Record<string, User> = {
    "entra-alice": { id: "alice", tenant: "t", login: "alice" },
    "entra-bob": { id: "bob", tenant: "t", login: "bob" },
    "entra-carol": { id: "carol", tenant: "t", login: "carol" },
  };
  const gateway = new OmpGateway({ fetch: provider as typeof fetch });
  const store = new SqliteStore();
  const service = new ControlPlane({
    store,
    verifier: { verify: async (token) => users[token] ?? Promise.reject(new Error("unknown")) },
    allowedUsers: new Set(["alice", "bob", "carol"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [new OmpProvider("github-copilot")],
    gateway,
  });
  const call = (method: string, path: string, token: string, body?: unknown) =>
    service.fetch(
      new Request(`http://control.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  for (const name of ["alice", "bob"]) {
    const login = { refresh: `refresh-${name}`, access: `access-${name}`, expires: Date.now() + TEN_YEARS };
    expect((await call("PUT", "/v1/logins/github-copilot", `entra-${name}`, { login })).status).toBe(200);
  }
  const models = (await (await call("GET", "/gateway/v1/models", "entra-alice")).json()) as { data: { id: string }[] };
  expect(models.data.length).toBeGreaterThan(0);
  // The fake provider answers in the OpenAI chat format, thus use a model with that format.
  const model = getBundledModels("github-copilot").find((entry) => entry.api === "openai-completions")!.id;
  expect(models.data.map((entry) => entry.id).join(" ")).toContain(model);
  const ask = { model, messages: [{ role: "user", content: "hi" }] };

  const tokenOf = async (name: string) =>
    ((await (await call("POST", `/v1/sandboxes/sbx-${name}/token`, `entra-${name}`)).json()) as { token: string }).token;
  const aliceSandbox = await tokenOf("alice");
  const bobSandbox = await tokenOf("bob");

  const first = await call("POST", "/gateway/v1/chat/completions", aliceSandbox, ask);
  expect(first.status).toBe(200);
  expect(JSON.stringify(await first.json())).toContain("hello");
  expect((await call("POST", "/gateway/v1/chat/completions", bobSandbox, ask)).status).toBe(200);

  // The model calls only: the gateway also asks GitHub for the model list of the account (0.9.3).
  const tokens = new Set(sent.filter((request) => request.url.includes("/chat/completions")).map((request) => request.authorization));
  expect(tokens).toEqual(new Set(["Bearer access-alice", "Bearer access-bob"]));
  const all = JSON.stringify(sent);
  expect(all).not.toContain("sbt_");
  expect(all).not.toContain("refresh-alice");

  // Each request that used tokens is in the usage record of its engineer, with its sandbox.
  expect((await call("POST", "/gateway/v1/chat/completions", "entra-alice", ask)).status).toBe(200);
  await service.flushUsage();
  type Usage = { usage: { day: string; sandboxId: string | null; provider: string; model: string; requests: number; input: number; output: number }[] };
  const usageOf = async (token: string) => ((await (await call("GET", "/v1/usage?days=2", token)).json()) as Usage).usage;
  const today = new Date().toISOString().slice(0, 10);
  const shape = { day: today, provider: "github-copilot", model, requests: 1, input: 7, output: 3 };
  const ofAlice = await usageOf("entra-alice");
  expect(ofAlice).toHaveLength(2);
  expect(ofAlice).toContainEqual(expect.objectContaining({ ...shape, sandboxId: "sbx-alice" }));
  expect(ofAlice).toContainEqual(expect.objectContaining({ ...shape, sandboxId: null }));
  expect(await usageOf("entra-bob")).toEqual([expect.objectContaining({ ...shape, sandboxId: "sbx-bob" })]);
  // A sandbox cannot read the usage, and it cannot give a false sandbox in the header.
  expect((await call("GET", "/v1/usage", bobSandbox)).status).toBe(403);

  // A real HTTP request with a large body (an agent sends its tools and its history) gets an answer.
  const server = Bun.serve({ port: 0, fetch: service.fetch });
  const large = { model, messages: [{ role: "user", content: "filler text ".repeat(40_000) }] };
  const big = await fetch(`http://127.0.0.1:${server.port}/gateway/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${bobSandbox}`, "content-type": "application/json" },
    body: JSON.stringify(large),
    signal: AbortSignal.timeout(20_000),
  });
  expect(big.status).toBe(200);
  await server.stop(true);

  // The headers that can carry the sandbox token stop at the service.
  const withHeaders = await service.fetch(
    new Request("http://control.test/gateway/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bobSandbox}`,
        "content-type": "application/json",
        "x-api-key": bobSandbox,
        "x-identity-header": bobSandbox,
        "proxy-authorization": `Bearer ${bobSandbox}`,
        cookie: `t=${bobSandbox}`,
      },
      body: JSON.stringify(ask),
    }),
  );
  expect(withHeaders.status).toBe(200);
  for (const name of ["x-api-key", "x-identity-header", "proxy-authorization", "cookie"]) {
    expect(sent.at(-1)!.headers[name]).toBeUndefined();
  }

  // An engineer with no login gets a clear instruction.
  const carol = await call("POST", "/gateway/v1/chat/completions", "entra-carol", ask);
  expect(carol.status).toBe(409);

  // A restart with a narrower pilot list blocks both sign-in and old sandbox capabilities before calling the gateway.
  const restricted = new ControlPlane({
    store,
    verifier: { verify: async (token) => users[token] ?? Promise.reject(new Error("unknown")) },
    allowedUsers: new Set(["bob"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    gateway,
  });
  const beforeDenied = sent.length;
  for (const token of ["entra-alice", aliceSandbox]) {
    const response = await restricted.fetch(new Request("http://control.test/gateway/v1/chat/completions", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(ask),
    }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
  }
  expect(sent.length).toBe(beforeDenied);
  expect((await restricted.fetch(new Request("http://control.test/gateway/v1/models", { headers: { authorization: "Bearer sbt_invalid" } }))).status).toBe(401);

  // After the delete of the sandbox, its token does not work.
  await call("DELETE", "/v1/sandboxes/sbx-alice", "entra-alice");
  expect((await call("POST", "/gateway/v1/chat/completions", aliceSandbox, ask)).status).toBe(401);
  gateway.close();
}, 60_000);
