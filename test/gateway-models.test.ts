// 0.9.3: the model list of a person comes from the account (GitHub Copilot `/models`), not only from the catalog.
// A model that the policy blocks is not in the list, and a model that the provider refuses goes out of the list.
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
import type { ModelList } from "../src/contract/models.ts";

const home = mkdtempSync(join(tmpdir(), "sand-gateway-models-"));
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

test("the model list follows the Copilot account and its policy, and a refused model leaves the list", async () => {
  const chat = getBundledModels("github-copilot").filter((model) => model.api === "openai-completions");
  expect(chat.length).toBeGreaterThanOrEqual(3);
  const [allowed, refused, blocked] = chat;
  const record = (id: string, extra: object = {}) => ({
    id, name: `Label ${id}`, object: "model", vendor: "test", version: id, model_picker_enabled: true,
    capabilities: { type: "chat", family: id, limits: { max_context_window_tokens: 100000, max_output_tokens: 4000 }, supports: { streaming: true, tool_calls: true } },
    policy: { state: "enabled" }, ...extra,
  });
  const sent: { url: string; model?: string; integration: string | null; authorization: string | null }[] = [];
  const provider = async (...args: Parameters<typeof fetch>) => {
    const request = new Request(args[0] as string, args[1]);
    const text = await request.text();
    const model = text ? (JSON.parse(text) as { model?: string }).model : undefined;
    sent.push({ url: request.url, model, integration: request.headers.get("copilot-integration-id"), authorization: request.headers.get("authorization") });
    if (request.url.endsWith("/models")) {
      return Response.json({ data: [record(allowed!.id), record(refused!.id), record(blocked!.id, { policy: { state: "disabled" } })] });
    }
    if (request.url.includes("/chat/completions") && model === refused!.id) {
      return Response.json({ error: { message: "The requested model is not supported.", code: "model_not_available_for_integrator" } }, { status: 400 });
    }
    if (request.url.includes("/chat/completions")) {
      const choices = [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: "stop" }];
      const body = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model, choices })}\n\ndata: [DONE]\n\n`;
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("not found", { status: 404 });
  };
  const users: Record<string, User> = { "entra-alice": { id: "alice", tenant: "t", login: "alice" } };
  const service = new ControlPlane({
    store: new SqliteStore(),
    verifier: { verify: async (token) => users[token] ?? Promise.reject(new Error("unknown")) },
    allowedUsers: new Set(["alice"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [new OmpProvider("github-copilot")],
    gateway: new OmpGateway({ fetch: provider as typeof fetch }),
  });
  const call = (method: string, path: string, token: string, body?: unknown) =>
    service.fetch(new Request(`http://control.test${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
  const list = async () => (await (await call("GET", "/v1/models?harness=omp", "entra-alice")).json()) as ModelList;

  // No login: no model, and an error that says what to do.
  const none = await list();
  expect(none.models).toEqual([]);
  expect(none.default).toBeNull();
  expect(none.error).toContain("sand login github-copilot");

  const login = { refresh: "refresh-alice", access: "access-alice", expires: Date.now() + TEN_YEARS, apiEndpoint: "https://api.enterprise.githubcopilot.com" };
  expect((await call("PUT", "/v1/logins/github-copilot", "entra-alice", { login })).status).toBe(200);
  const first = await list();
  const ids = first.models.map((model) => model.id);
  expect(first.providers).toEqual([{ id: "github-copilot", source: "account" }]);
  expect(ids).toContain(`github-copilot/${allowed!.id}`);
  expect(ids).toContain(`github-copilot/${refused!.id}`);
  // The policy of the organization disabled this model: it is not in the list, and the gateway does not route it.
  expect(ids).not.toContain(`github-copilot/${blocked!.id}`);
  expect(first.default).not.toBeNull();
  expect(ids).toContain(first.default!);

  const token = ((await (await call("POST", "/v1/sandboxes/sbx-alice/token", "entra-alice")).json()) as { token: string }).token;
  const ask = (id: string) => call("POST", "/gateway/v1/chat/completions", token, { model: id, messages: [{ role: "user", content: "hi" }] });
  expect((await ask(blocked!.id)).status).toBe(404);
  expect((await ask(allowed!.id)).status).toBe(200);
  // The provider tells the selected model to the provider: the outbound request has that model.
  const outbound = sent.filter((entry) => entry.url.includes("/chat/completions"));
  expect(outbound.at(-1)!.model).toBe(allowed!.id);
  const integration = outbound.at(-1)!.integration;

  // The provider refuses a model for the client integration: the gateway gives the error to the agent, and the model
  // leaves the list of the person. The gateway does not change the integration identity itself.
  const before = sent.length;
  expect((await ask(refused!.id)).status).toBeGreaterThanOrEqual(400);
  const tries = sent.slice(before).filter((entry) => entry.url.includes("/chat/completions"));
  expect(tries.length).toBeGreaterThan(0);
  expect(tries.every((entry) => entry.model === refused!.id)).toBe(true);
  expect(tries[0]!.integration).toBe(integration);
  const after = await list();
  expect(after.models.map((model) => model.id)).not.toContain(`github-copilot/${refused!.id}`);
  expect(after.models.map((model) => model.id)).toContain(`github-copilot/${allowed!.id}`);

  // No GitHub token of the person goes to the agent.
  expect(JSON.stringify(after)).not.toContain("access-alice");
});
