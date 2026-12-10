import { afterEach, expect, test } from "bun:test";
import { HttpApi } from "@sand/client-core/http.ts";
import type { PromptWaitAnswer } from "@sand/client-core/api.ts";
import { ControlClient, renewingToken } from "../src/client/control.ts";
import { waitSessionPrompt } from "../src/client/session-wait.ts";
import type { SessionPromptRef } from "../src/client/session-prompt.ts";

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const ref: SessionPromptRef = { sandboxId: "sbx_one", sessionId: "ses_one", promptId: "prm_one" };
const saved = process.env.SAND_CONTROL_TOKEN;

afterEach(() => {
  if (saved === undefined) delete process.env.SAND_CONTROL_TOKEN;
  else process.env.SAND_CONTROL_TOKEN = saved;
});

/** An unsigned JWT with an "exp" claim (ms from 1970). The fakes read only the claims. */
function jwt(name: string, expiresMs: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ name, exp: Math.floor(expiresMs / 1000) })}.`;
}

const answerOf = (status: PromptWaitAnswer["status"]): PromptWaitAnswer => ({
  status,
  bridge: true,
  sessionStatus: status === "running" ? "running" : "idle",
  prompt: { id: ref.promptId, status: status === "running" ? "processing" : "completed", startedAt: new Date(T0).toISOString(), error: null, createdAt: new Date(T0).toISOString() },
});

/** A fake session API: it accepts a token that `accepts` allows, and answers 401 for any other. */
function fakeFetch(accepts: (token: string) => boolean, replies: () => PromptWaitAnswer) {
  const seen: string[] = [];
  const fetch = async (request: Request) => {
    const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    seen.push(token);
    if (!accepts(token)) {
      return Response.json({ error: { code: "unauthenticated", message: 'the Entra token is not valid: "exp" claim timestamp check failed' } }, { status: 401 });
    }
    return Response.json(replies());
  };
  return { fetch, seen };
}

test("renewingToken holds a token until shortly before its exp, then gets a new one", async () => {
  let clock = T0;
  const asked: boolean[] = [];
  const source = renewingToken(async (fresh) => {
    asked.push(fresh);
    return jwt(`t${asked.length}`, clock + HOUR);
  }, () => clock);
  const first = await source.token();
  clock += 30 * 60_000;
  expect(await source.token()).toBe(first);
  clock += 29 * 60_000; // 1 minute before exp: inside the renew margin
  const second = await source.token();
  expect(second).not.toBe(first);
  expect(asked).toEqual([false, false]);
  source.onUnauthorized();
  const third = await source.token();
  expect(third).not.toBe(second);
  // After a 401 the token is not taken from a cache.
  expect(asked).toEqual([false, false, true]);
});

test("a long wait renews an expired token: 401, then the renewed token is accepted", async () => {
  const issued: string[] = [];
  const source = renewingToken(async () => {
    const token = jwt(`t${issued.length + 1}`, Date.now() + HOUR);
    issued.push(token);
    return token;
  });
  const seen: string[] = [];
  let polls = 0;
  const http = new HttpApi({
    baseUrl: "http://control.test",
    ...source,
    fetch: async (request) => {
      const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      seen.push(token);
      polls++;
      // From the third request, the control plane refuses the first token, as Entra's "exp" check does.
      if (polls >= 3 && token === issued[0]) {
        return Response.json({ error: { code: "unauthenticated", message: 'the Entra token is not valid: "exp" claim timestamp check failed' } }, { status: 401 });
      }
      return Response.json(answerOf(polls >= 6 ? "done" : "running"));
    },
  });
  const outcome = await waitSessionPrompt(http, ref, { timeoutSeconds: 7200, sleep: async () => {} });
  expect(outcome.answer.status).toBe("done");
  expect(outcome.timedOut).toBe(false);
  expect(issued).toHaveLength(2);
  const [first, renewed] = issued as [string, string];
  expect(seen).toEqual([first, first, first, renewed, renewed, renewed]);
});

test("a wait across the token's exp gets a new token before it expires", async () => {
  let clock = T0;
  let issued = 0;
  const valid = new Set<string>();
  const source = renewingToken(async () => {
    issued++;
    const token = jwt(`t${issued}`, clock + HOUR);
    valid.add(token);
    return token;
  }, () => clock);
  let polls = 0;
  const api = fakeFetch(
    (token) => valid.has(token) && JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).exp * 1000 > clock,
    () => {
      polls++;
      clock += 25_000; // each long poll takes 25 s
      return answerOf(clock - T0 >= 2 * HOUR ? "done" : "running");
    },
  );
  const http = new HttpApi({ baseUrl: "http://control.test", fetch: api.fetch, ...source });
  const outcome = await waitSessionPrompt(http, ref, { timeoutSeconds: 7200 + 60, now: () => clock, sleep: async () => {} });
  expect(outcome.answer.status).toBe("done");
  expect(issued).toBeGreaterThanOrEqual(2);
  expect(polls).toBeGreaterThan(280);
});

test("a second 401 in a row ends the wait with the error", async () => {
  const source = renewingToken(async () => jwt("t", Date.now() + HOUR));
  const api = fakeFetch(() => false, () => answerOf("running"));
  const http = new HttpApi({ baseUrl: "http://control.test", fetch: api.fetch, ...source });
  await expect(waitSessionPrompt(http, ref, { timeoutSeconds: 60, sleep: async () => {} })).rejects.toMatchObject({ status: 401 });
  expect(api.seen).toHaveLength(2);
});

test("ControlClient renews the token after a 401, for plain requests and for its session API", async () => {
  process.env.SAND_CONTROL_TOKEN = "old";
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      seen.push(token);
      if (token !== "new") {
        // The token source now has a renewed token (as Entra would give for a fresh request).
        process.env.SAND_CONTROL_TOKEN = "new";
        return Response.json({ error: { code: "unauthenticated", message: "expired" } }, { status: 401 });
      }
      const url = new URL(request.url);
      if (url.pathname === "/v1/me") return Response.json({ user: { id: "u", tenant: "t", login: "a@test" } });
      return Response.json(answerOf("done"));
    },
  });
  try {
    const client = new ControlClient({ url: `http://127.0.0.1:${server.port}`, clientId: "22222222-2222-2222-2222-222222222222" });
    expect((await client.me()).user.login).toBe("a@test");
    expect(seen).toEqual(["old", "new"]);

    process.env.SAND_CONTROL_TOKEN = "old";
    seen.length = 0;
    const outcome = await waitSessionPrompt(client.sessionApi(), ref, { timeoutSeconds: 60 });
    expect(outcome.answer.status).toBe("done");
    expect(seen).toEqual(["old", "new"]);
  } finally {
    server.stop(true);
  }
});
