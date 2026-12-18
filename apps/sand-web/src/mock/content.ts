// Hand-written transcripts for the mock sessions. The shapes are the Item types of section 8.
// The content follows the recorded sessions of spikes 0.1 and 0.2 (to-do list, shell, edit, question, subagent, steer).
import type { Item, TodoEntry } from "@sand/client-core/types.ts";

export class Ids {
  private n = 0;
  constructor(private prefix: string) {}
  next(kind: string) { return `${this.prefix}_${kind}_${(++this.n).toString(36)}`; }
}

export const DIFF_STREAM = `--- a/src/control/stream.ts
+++ b/src/control/stream.ts
@@ -12,14 +12,28 @@ import { encodeFrame } from "./frames.ts";
 export interface StreamOptions {
   sessionId: string;
   after: number;
+  /** The interval of the heartbeat frame, in milliseconds. */
+  heartbeatMs?: number;
 }

 export function openStream(req: Request, opts: StreamOptions): Response {
   const { readable, writable } = new TransformStream<Uint8Array>();
   const writer = writable.getWriter();
-  const sub = events.subscribe(opts.sessionId, opts.after, (e) => {
-    writer.write(encodeFrame({ id: e.seq, event: e.type, data: e }));
-  });
-  req.signal.addEventListener("abort", () => sub.close());
+  const sub = events.subscribe(opts.sessionId, opts.after, (e) => {
+    void writer.write(encodeFrame({ id: e.seq, event: e.type, data: e }));
+  });
+  // A proxy closes an idle connection. The heartbeat keeps it open, and the client
+  // sees a dead stream after two missed frames.
+  const beat = setInterval(() => {
+    void writer.write(encodeFrame({ event: "heartbeat", data: { at: Date.now() } }));
+  }, opts.heartbeatMs ?? 15_000);
+  req.signal.addEventListener("abort", () => {
+    clearInterval(beat);
+    sub.close();
+    void writer.close();
+  });
   return new Response(readable, {
     headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
   });
`;

export const DIFF_TEST = `--- a/test/control/stream.test.ts
+++ b/test/control/stream.test.ts
@@ -40,6 +40,22 @@ describe("session stream", () => {
     expect(frames.map((f) => f.id)).toEqual([4, 5, 6]);
   });

+  test("sends a heartbeat frame", async () => {
+    const res = openStream(new Request("http://x/"), { sessionId: "s1", after: 0, heartbeatMs: 20 });
+    const frames = await readFrames(res, { ms: 70 });
+    const beats = frames.filter((f) => f.event === "heartbeat");
+    expect(beats.length).toBeGreaterThanOrEqual(2);
+    expect(beats.every((f) => f.id === undefined)).toBe(true);
+  });
+
   test("closes on abort", async () => {
`;

export const DIFF_BRIDGE = `--- a/src/bridge/connect.ts
+++ b/src/bridge/connect.ts
@@ -21,9 +21,17 @@ export async function connect(url: string, token: string, cursor: number) {
-  const res = await fetch(\`\${url}/bridge\`, { headers: { authorization: \`Bearer \${token}\` } });
-  if (!res.ok) throw new Error(\`bridge connect: \${res.status}\`);
-  return res.body!;
+  for (let attempt = 0; ; attempt++) {
+    const res = await fetch(\`\${url}/bridge?after=\${cursor}\`, {
+      headers: { authorization: \`Bearer \${token}\` },
+    });
+    if (res.status === 410) throw new GenerationGone();   // an old sandbox after a move
+    if (res.ok) return res.body!;
+    await sleep(backoff(attempt));
+  }
 }
`;

const LS_OUTPUT = `total 64
drwxr-xr-x  9 sand sand  4096 Nov 25 09:51 .
drwxr-xr-x  3 sand sand  4096 Nov 25 09:40 ..
drwxr-xr-x  8 sand sand  4096 Nov 25 09:51 .git
-rw-r--r--  1 sand sand    72 Nov 25 09:51 .gitignore
-rw-r--r--  1 sand sand  9182 Nov 25 09:51 CHANGELOG.md
-rw-r--r--  1 sand sand  6610 Nov 25 09:51 README.md
-rw-r--r--  1 sand sand 41377 Nov 25 09:51 bun.lock
drwxr-xr-x  4 sand sand  4096 Nov 25 09:51 docs
drwxr-xr-x  3 sand sand  4096 Nov 25 09:51 infra
-rw-r--r--  1 sand sand   441 Nov 25 09:51 package.json
drwxr-xr-x  9 sand sand  4096 Nov 25 09:51 src
drwxr-xr-x  6 sand sand  4096 Nov 25 09:51 test
-rw-r--r--  1 sand sand   452 Nov 25 09:51 tsconfig.json`;

export const TEST_OUTPUT = `bun test v1.3.14

test/control/stream.test.ts:
(pass) session stream > replays events after the cursor [3.12ms]
(pass) session stream > sends a heartbeat frame [71.40ms]
(pass) session stream > closes on abort [0.88ms]

test/control/sessions.test.ts:
(pass) sessions > makes a personal project on first use [4.02ms]
(pass) sessions > lists sessions in four groups [2.77ms]
(pass) sessions > a repeat of a prompt with the same clientRequestId gives the same result [1.31ms]
(pass) sessions > only one prompt is processing [0.97ms]

 7 pass
 0 fail
 19 expect() calls
Ran 7 tests across 2 files. [212.00ms]`;

const TSC_FAIL = `src/control/stream.ts(31,7): error TS2345: Argument of type 'number | undefined' is not assignable to parameter of type 'number'.
  Type 'undefined' is not assignable to type 'number'.

Found 1 error in src/control/stream.ts:31`;

const todo = (id: string, texts: [string, TodoEntry["status"]][]): Item =>
  ({ kind: "todo", id, entries: texts.map(([text, status]) => ({ text, status })) });

/** The main mock transcript: the session "Add an SSE heartbeat to the session stream". All kinds of items. */
export function heartbeatTranscript(p: string): Item[] {
  const id = new Ids(p);
  const sub = id.next("sub");
  const task = id.next("tool");
  const items: Item[] = [
    { kind: "user_message", id: id.next("user"), text: "The Azure ingress closes the session stream after 240 s with no data. Add a heartbeat frame to `GET /v1/sessions/{id}/stream` each 15 s, as section 9 of `docs/ui-architecture.md` says. Add a test." },
    { kind: "reasoning", id: id.next("reason"), text: "The stream is in `src/control/stream.ts`. I must read it first, and find how frames are encoded. A heartbeat frame has no `id`, so a client does not move its cursor. I should check the test helpers for reading frames with a time limit.\n\nThe interval must be an option so that the test does not wait 15 s." },
    todo(id.next("todo"), [
      ["Read the stream code and the frame encoder", "completed"],
      ["Add the heartbeat with an interval option", "completed"],
      ["Clear the interval on abort", "completed"],
      ["Add a test with a short interval", "in_progress"],
      ["Run the control tests and the typecheck", "pending"],
    ]),
    { kind: "tool_call", id: id.next("tool"), name: "bash", status: "completed", detail: { type: "shell", command: "ls -la", cwd: "/workspace/sand", output: LS_OUTPUT, exitCode: 0 } },
    { kind: "tool_call", id: id.next("tool"), name: "read", status: "completed", detail: { type: "read", path: "src/control/stream.ts" } },
    { kind: "tool_call", id: id.next("tool"), name: "grep", status: "completed", detail: { type: "search", query: "encodeFrame", resultCount: 6 } },
    { kind: "tool_call", id: task, name: "task", status: "completed", detail: { type: "other", title: "Find how other services send SSE heartbeats", input: { agent: "explore", prompt: "Find the SSE heartbeat format that proxies keep open. Check comments, ping events, and empty data lines." } } },
    { kind: "subagent", id: sub, agent: "explore", title: "Find how other services send SSE heartbeats", parentItemId: task, status: "completed" },
    { kind: "tool_call", id: id.next("tool"), name: "fetch", status: "completed", parentItemId: sub, detail: { type: "fetch", url: "https://html.spec.whatwg.org/multipage/server-sent-events.html" } },
    { kind: "tool_call", id: id.next("tool"), name: "grep", status: "completed", parentItemId: sub, detail: { type: "search", query: "heartbeat|keepalive", resultCount: 11 } },
    { kind: "tool_call", id: id.next("tool"), name: "read", status: "completed", parentItemId: sub, detail: { type: "read", path: "docs/research/spike-sse-ingress.md" } },
    { kind: "assistant_message", id: id.next("asst"), parentItemId: sub, text: "A comment line (`: ping`) is the smallest frame, but section 9 names an `event: heartbeat` frame. Use the named event: a client can measure the gap." },
    { kind: "assistant_message", id: id.next("asst"), text: "The subagent agrees with section 9: a named `heartbeat` event with **no `id`**, so the client cursor stays the same. I now change `openStream`." },
    { kind: "tool_call", id: id.next("tool"), name: "edit", status: "completed", detail: { type: "edit", path: "src/control/stream.ts", diff: DIFF_STREAM } },
    { kind: "tool_call", id: id.next("tool"), name: "bash", status: "failed", error: "exit code 2", detail: { type: "shell", command: "bun run typecheck", cwd: "/workspace/sand", output: TSC_FAIL, exitCode: 2 } },
    { kind: "reasoning", id: id.next("reason"), text: "`opts.heartbeatMs ?? 15_000` is fine. The error is in line 31: `opts.after` can be undefined from the query string parser. I give it a default of 0 at the route." },
    { kind: "tool_call", id: id.next("tool"), name: "edit", status: "completed", detail: { type: "edit", path: "test/control/stream.test.ts", diff: DIFF_TEST } },
    { kind: "tool_call", id: id.next("tool"), name: "mcp__default_call_tool", status: "completed", detail: { type: "other", input: { name: "ado__get_build", arguments: { project: "Platform", buildId: 438285 } }, output: "Build 438285 · succeeded · 14 changes" } },
    { kind: "tool_call", id: id.next("tool"), name: "write", status: "completed", detail: { type: "write", path: "xd://mcp__default_tool_search" } },
    { kind: "tool_call", id: id.next("tool"), name: "mcp__github__search_issues", status: "completed", detail: { type: "other", title: "github: search issues", input: { repo: "sand", q: "heartbeat stream" }, output: { total: 1, items: [{ number: 214, title: "Session stream drops after 4 minutes on Azure", state: "open" }] } } },
    { kind: "compaction", id: id.next("compact"), status: "completed" },
    { kind: "user_message", id: id.next("user"), text: "Good. Also link issue #214 in the commit message." },
    { kind: "assistant_message", id: id.next("asst"), text: [
      "I changed two files:",
      "",
      "| File | Change |",
      "| --- | --- |",
      "| `src/control/stream.ts` | A `heartbeat` frame each `heartbeatMs` (default 15 s). The interval stops on abort. |",
      "| `test/control/stream.test.ts` | A test with a 20 ms interval. |",
      "",
      "The frame on the wire:",
      "",
      "```text",
      "event: heartbeat",
      "data: {\"at\":1764064300000}",
      "```",
      "",
      "The commit message will end with `Fixes #214`. Next, I run the control tests.",
    ].join("\n") },
  ];
  return items;
}

/** The transcript of the live session: the bridge reconnect. The live turn adds to it. */
export function reconnectTranscript(p: string): Item[] {
  const id = new Ids(p);
  return [
    { kind: "user_message", id: id.next("user"), text: "When the control plane restarts, the bridge stops. Make it connect again with its cursor, with a backoff. A `410` means a newer sandbox has the session: then the bridge must stop for good." },
    { kind: "reasoning", id: id.next("reason"), text: "The connect function is in `src/bridge/connect.ts`. It makes one fetch and throws on any error. I need a loop with backoff, and a special case for 410." },
    todo(id.next("todo"), [
      ["Add a loop with backoff to connect()", "completed"],
      ["Stop for good on 410 (GenerationGone)", "completed"],
      ["Send the cursor as ?after=", "in_progress"],
      ["Test: restart of the control plane", "pending"],
    ]),
    { kind: "tool_call", id: id.next("tool"), name: "Read", status: "completed", detail: { type: "read", path: "src/bridge/connect.ts" } },
    { kind: "tool_call", id: id.next("tool"), name: "Edit", status: "completed", detail: { type: "edit", path: "src/bridge/connect.ts", diff: DIFF_BRIDGE } },
    { kind: "background_job", id: id.next("job"), label: "bun run dev:control (port 8787)", status: "running" },
    { kind: "assistant_message", id: id.next("asst"), text: "The loop is in place. I started a local control plane in the background so that I can restart it during the test." },
    { kind: "user_message", id: id.next("user"), text: "Run the bridge tests, then restart the control plane while a turn runs." },
  ];
}

/** A short transcript for the other sessions. */
export function shortTranscript(p: string, prompt: string, answer: string, extra: Item[] = []): Item[] {
  const id = new Ids(p);
  return [
    { kind: "user_message", id: id.next("user"), text: prompt },
    { kind: "tool_call", id: id.next("tool"), name: "bash", status: "completed", detail: { type: "shell", command: "git status --short && git log --oneline -n 5", cwd: "/workspace/sand", output: " M src/control/sessions.ts\n?? test/control/items.test.ts\n1c2d6b1 Architecture: apply spike 0.7\n09e7fbe Spike 0.7: web stack measurements\nc27542c Architecture: apply spike 0.3\n71901ff Spike 0.3: OMP and Claude Code resume\n1958f41 Architecture: apply spike 0.2", exitCode: 0 } },
    ...extra,
    { kind: "assistant_message", id: id.next("asst"), text: answer },
  ];
}

export const LIVE_ANSWER = [
  "All bridge tests pass. Then I restarted the control plane during a turn:",
  "",
  "1. The bridge lost the stream and waited **250 ms**, then **500 ms**.",
  "2. The third attempt connected with `?after=1841`.",
  "3. The control plane sent the events from `1842`. No event was lost, and no event came two times.",
  "",
  "```ts",
  "// src/bridge/connect.ts",
  "const backoff = (n: number) => Math.min(250 * 2 ** n, 10_000) * (0.5 + Math.random() / 2);",
  "```",
  "",
  "One open item: a `410` during a move stops the bridge, but the harness process stays. I suggest that the bridge calls `adapter.stop()` before it exits. Do you want me to add that?",
].join("\n");

export const LIVE_REASONING = "The tests are in `test/bridge/`. I run them first. Then I need a turn that runs while I restart the control plane: a `sleep 5` in a shell tool is enough. I watch the cursor in the bridge log.";

export const LIVE_TEST_OUTPUT = `bun test v1.3.14

test/bridge/connect.test.ts:
(pass) connect > sends the cursor as ?after= [2.10ms]
(pass) connect > waits with backoff on 503 [251.70ms]
(pass) connect > stops on 410 [0.64ms]

test/bridge/adapter.test.ts:
(pass) adapter > maps item.text.delta to draft frames [1.88ms]
(pass) adapter > one item.upsert at the end of a message [0.92ms]

 5 pass
 0 fail
Ran 5 tests across 2 files. [301.00ms]`;

/** Hand-written diffs have wrong line counts in the hunk headers. This sets the counts from the lines. */
export function normalizeDiff(diff: string): string {
  const lines = diff.replace(/\n+$/, "").split("\n");
  const out: string[] = [];
  let hunkAt = -1, oldN = 0, newN = 0;
  const close = () => {
    if (hunkAt < 0) return;
    out[hunkAt] = out[hunkAt]!.replace(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/, (_m, a, b) => `@@ -${a},${oldN} +${b},${newN} @@`);
  };
  for (const l of lines) {
    if (l.startsWith("@@")) { close(); hunkAt = out.length; oldN = 0; newN = 0; out.push(l); continue; }
    if (hunkAt >= 0) {
      if (l.startsWith("+")) newN++;
      else if (l.startsWith("-")) oldN++;
      else { oldN++; newN++; }
    }
    out.push(hunkAt >= 0 && l === "" ? " " : l);
  }
  close();
  return out.join("\n") + "\n";
}
