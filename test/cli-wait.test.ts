import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../src/engine/catalog.ts";
import { clearSessionPrompt, lastSessionPrompt, rememberSessionPrompt } from "../src/client/session-prompt.ts";

const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");
const home = mkdtempSync(join(tmpdir(), "sand-cli-wait-"));
const SESSION = "ses_wait";
const PROMPT = "prm_wait";
const JSON_HEADERS = { "content-type": "application/json" };

afterAll(() => rmSync(home, { recursive: true, force: true }));

async function sand(env: Record<string, string>, ...args: string[]) {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: {
      ...process.env,
      SAND_HOME: home,
      SAND_BACKEND: "fake",
      SAND_AZURE_SUBSCRIPTION: "",
      SAND_AZURE_RESOURCE_GROUP: "",
      SAND_AZURE_GROUP: "",
      SAND_AZURE_REGION: "",
      SAND_CONTROL_TOKEN: "wait-test-token",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** The wait answer of the control plane for the saved prompt. */
const answer = (status: "done" | "running", promptStatus: "completed" | "processing") =>
  new Response(JSON.stringify({
    status,
    bridge: true,
    sessionStatus: promptStatus === "processing" ? "running" : "idle",
    prompt: { id: PROMPT, status: promptStatus, startedAt: "2026-01-01T00:00:00.000Z", error: null, createdAt: "2026-01-01T00:00:00.000Z" },
  }), { headers: JSON_HEADERS });

/**
 * One reply of the fake control plane. It gets the `timeout` of the request, as the real long poll does.
 * A reply may sleep for that timeout: `sand` runs in its own process and measures `--timeout` with the platform
 * clock, so a fake clock cannot drive it. This integration test accepts that real time.
 */
type Reply = (timeout: number) => Promise<Response>;

/** A control plane with the one route that `sand wait` uses. Call N gets reply N; the last reply repeats. */
function fakeControl(replies: Reply[]) {
  const asked: string[] = [];
  const queries: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== `/v1/sessions/${SESSION}/prompts/${PROMPT}/wait`) return new Response("no such route", { status: 404 });
      const timeout = url.searchParams.get("timeout") ?? "";
      queries.push(url.search);
      asked.push(timeout);
      return replies[Math.min(asked.length, replies.length) - 1]!(Number(timeout));
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, asked, queries, stop: () => server.stop(true) };
}

let sandboxId = "";

beforeAll(async () => {
  expect((await sand({}, "new", "demo", "--backend", "fake", "--harness", "omp")).exitCode).toBe(0);
  const catalog = new Catalog(join(home, "catalog.db"));
  sandboxId = catalog.getByName("demo")!.id;
  catalog.close();
  rememberSessionPrompt(home, { sandboxId, sessionId: SESSION, promptId: PROMPT });
});

function connect(url: string) {
  writeFileSync(join(home, "config.json"), JSON.stringify({ control: { url, clientId: "22222222-2222-2222-2222-222222222222" } }));
}

test("sand wait tries a 504 again, then reports the status", async () => {
  const fake = fakeControl([
    async () => new Response("stream timeout", { status: 504 }),
    async () => answer("done", "completed"),
  ]);
  try {
    connect(fake.url);
    const result = await sand({}, "wait", "demo", "--timeout", "30");
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("the control plane answered 504; trying again in 1 s.");
    expect(result.stdout).toContain(`prompt ${PROMPT}: done`);
    expect(fake.asked).toEqual(["0", "0"]);
  } finally {
    fake.stop();
  }
}, 30_000);

test("sand wait --timeout ends at the timeout with the current status", async () => {
  const fake = fakeControl([
    async (timeout) => {
      await Bun.sleep(timeout * 1000);
      return answer("running", "processing");
    },
  ]);
  try {
    connect(fake.url);
    const started = Date.now();
    const result = await sand({}, "wait", "demo", "--timeout", "2");
    const elapsed = Date.now() - started;
    expect(result.exitCode).toBe(124);
    expect(result.stdout).toContain(`prompt ${PROMPT}: running`);
    // The first call asks for no wait; the long poll asks for the 2 seconds that are left.
    expect(fake.asked).toEqual(["0", "2"]);
    expect(elapsed).toBeLessThan(10_000);
  } finally {
    fake.stop();
  }
}, 30_000);

test("sand wait accepts a duration for --timeout and exits 2 on a bad value", async () => {
  const fake = fakeControl([async () => answer("done", "completed")]);
  try {
    connect(fake.url);
    expect((await sand({}, "wait", "demo", "--timeout", "3h")).exitCode).toBe(0);
    const bad = await sand({}, "wait", "demo", "--timeout", "soon");
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr).toStartWith('sand: invalid: --timeout must be a duration such as "90" or "10m"');
  } finally {
    fake.stop();
  }
});

test("a failed request ends sand with one line and exit 1; SAND_DEBUG=1 adds the stack", async () => {
  const notFound = async () => new Response(JSON.stringify({ error: { code: "not_found", message: "no such prompt" } }), { status: 404, headers: JSON_HEADERS });
  const fake = fakeControl([notFound]);
  try {
    connect(fake.url);
    const quiet = await sand({ SAND_DEBUG: "" }, "wait", "demo", "--timeout", "5");
    expect(quiet.exitCode).toBe(1);
    expect(quiet.stderr).toBe("sand: not_found: no such prompt\n");
    const loud = await sand({ SAND_DEBUG: "1" }, "wait", "demo", "--timeout", "5");
    expect(loud.exitCode).toBe(1);
    expect(loud.stderr).toContain("sand: not_found: no such prompt\n");
    expect(loud.stderr).toContain("    at ");
  } finally {
    fake.stop();
  }
});
test("sand wait handles a no_bridge max-time interrupt and reports the terminal reason", async () => {
  let waits = 0;
  let interrupts = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
  const terminal = {
    status: "interrupted",
    bridge: false,
    sessionStatus: "idle",
    prompt: { id: PROMPT, status: "canceled", startedAt: "2026-01-01T00:00:00.000Z", error: "bridge_lost", createdAt: "2026-01-01T00:00:00.000Z" },
    result: { text: null, model: null, usage: null, error: "bridge_lost" },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === `/v1/sessions/${SESSION}/prompts/${PROMPT}/wait`) {
        waits++;
        return json(waits >= 3 ? terminal : {
          status: "running",
          bridge: false,
          sessionStatus: "running",
          prompt: { id: PROMPT, status: "processing", startedAt: "2026-01-01T00:00:00.000Z", error: null, createdAt: "2026-01-01T00:00:00.000Z" },
        });
      }
      if (pathname === `/v1/sessions/${SESSION}`) {
        return json({
          session: {
            id: SESSION, projectId: "prj_wait", title: "wait", ownerUserId: "alice", visibility: "private", mode: "chat", source: "bridge",
            harness: "omp", status: "running", statusVersion: 1, attention: "none", currentSandboxId: sandboxId, backend: "fake", capabilities: [],
            lastSeq: 1, lastReadSeq: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", archivedAt: null,
          },
          queue: [{ id: PROMPT, content: "work", intent: "queue", status: "processing" }],
          requests: [], items: [], drafts: [], config: null, bridge: false, lastSeq: 1,
        });
      }
      if (pathname === `/v1/sessions/${SESSION}/interrupt`) {
        interrupts++;
        return json({ error: { code: "no_bridge", message: "the session has no connected bridge" } }, 409);
      }
      return new Response("no such route", { status: 404 });
    },
  });
  try {
    rememberSessionPrompt(home, { sandboxId, sessionId: SESSION, promptId: PROMPT, maxTimeMs: 1 });
    connect(`http://127.0.0.1:${server.port}`);
    const result = await sand({}, "wait", "demo");
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain(`prompt ${PROMPT}: failed`);
    expect(result.stderr).toContain("error: bridge_lost");
    expect(interrupts).toBe(1);
    expect(waits).toBe(3);
  } finally {
    rememberSessionPrompt(home, { sandboxId, sessionId: SESSION, promptId: PROMPT });
    await server.stop(true);
  }
});

test("sand wait and result recover a queued first prompt before bridge hello", async () => {
  const saved = lastSessionPrompt(home, sandboxId);
  expect(saved).not.toBeNull();
  clearSessionPrompt(home, sandboxId);
  const createdAt = new Date().toISOString();
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: JSON_HEADERS });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/sessions" && request.method === "GET") {
        return json({ sessions: [{ id: SESSION, mode: "chat", archivedAt: null, currentSandboxId: sandboxId }] });
      }
      if (pathname === `/v1/sessions/${SESSION}`) {
        return json({
          session: {
            id: SESSION, projectId: "prj_wait", title: "queued", ownerUserId: "alice", visibility: "private", mode: "chat", source: "bridge",
            harness: "omp", status: "starting", statusVersion: 1, attention: "none", currentSandboxId: sandboxId, backend: "azure", capabilities: [],
            lastSeq: 0, lastReadSeq: 0, createdAt, updatedAt: createdAt, archivedAt: null,
          },
          queue: [{ id: PROMPT, content: "first prompt", intent: "queue", status: "queued" }],
          requests: [], items: [], drafts: [], config: null, failure: null, bridge: false, lastSeq: 0,
        });
      }
      if (pathname === `/v1/sessions/${SESSION}/prompts/${PROMPT}/wait`) {
        return json({
          status: "running",
          bridge: false,
          sessionStatus: "starting",
          prompt: { id: PROMPT, content: "first prompt", intent: "queue", status: "queued", startedAt: null, error: null, createdAt },
        });
      }
      return new Response("no such route", { status: 404 });
    },
  });
  try {
    connect(`http://127.0.0.1:${server.port}`);
    const result = await sand({}, "result", "demo");
    expect(result.stderr).toContain("The prompt has not started yet.");
    expect(result.exitCode).toBe(3);
    expect(lastSessionPrompt(home, sandboxId)).toEqual({ sandboxId, sessionId: SESSION, promptId: PROMPT });
    clearSessionPrompt(home, sandboxId);

    const waiting = await sand({}, "wait", "demo", "--timeout", "0");
    expect(waiting.exitCode).toBe(124);
    expect(waiting.stdout).toContain(`prompt ${PROMPT}: running`);
    expect(waiting.stderr).not.toContain("no sent session prompt");
  } finally {
    if (saved) rememberSessionPrompt(home, saved);
    else clearSessionPrompt(home, sandboxId);
    await server.stop(true);
  }
});

test("sand wait and result report an open request with exit 4", async () => {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const request = {
    id: "r1", sessionId: SESSION, promptId: PROMPT,
    request: { id: "r1", kind: "question", title: "Which color?", questions: [{ id: "color", text: "Which color?", options: ["Red", "Blue"], multiSelect: false }] },
    status: "open", resolvedBy: null, resolution: null, createdAt, resolvedAt: null,
  };
  const input = () => new Response(JSON.stringify({
    status: "running", bridge: true, sessionStatus: "running", needsInput: true, parked: false, requests: [request],
    prompt: { id: PROMPT, status: "processing", startedAt: createdAt, error: null, createdAt },
  }), { headers: JSON_HEADERS });
  const fake = fakeControl([async () => input()]);
  try {
    connect(fake.url);
    const waiting = await sand({}, "wait", "demo", "--json");
    expect(waiting.exitCode).toBe(4);
    expect(JSON.parse(waiting.stdout)).toMatchObject({
      status: "needs_input", parked: false,
      requests: [{ id: "r1", kind: "question", title: "Which color?", answer: "sand answer demo r1 <value>" }],
    });
    expect(fake.queries).toEqual(["?timeout=0&until=input"]);

    const result = await sand({}, "result", "demo", "--json");
    expect(result.exitCode).toBe(4);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "needs_input", requests: [{ id: "r1" }] });
  } finally {
    fake.stop();
  }
});

test("--through-input prints a request once and waits for completion", async () => {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const request = {
    id: "r2", sessionId: SESSION, promptId: PROMPT,
    request: { id: "r2", kind: "question", title: "Which database?", questions: [{ id: "db", text: "Which database?", options: ["Postgres", "SQLite"], multiSelect: false }] },
    status: "open", resolvedBy: null, resolution: null, createdAt, resolvedAt: null,
  };
  const input = new Response(JSON.stringify({
    status: "running", bridge: true, sessionStatus: "running", needsInput: true, parked: false, requests: [request],
    prompt: { id: PROMPT, status: "processing", startedAt: createdAt, error: null, createdAt },
  }), { headers: JSON_HEADERS });
  const fake = fakeControl([async () => input, async () => answer("done", "completed")]);
  try {
    connect(fake.url);
    const waiting = await sand({}, "wait", "demo", "--through-input");
    expect(waiting.exitCode).toBe(0);
    expect(waiting.stderr.match(/The agent asks \(request r2/g)).toHaveLength(1);
    expect(waiting.stderr).toContain("sand answer demo r2 <value>");
    expect(waiting.stdout).toContain(`prompt ${PROMPT}: done`);
  } finally {
    fake.stop();
  }
});
