import { expect, test } from "bun:test";
import { sendTurn, turnResult, waitTurn, type TurnHost } from "../src/client/turn.ts";
import { SandError, type ExecRequest } from "../src/contract/types.ts";
import { getHarness, parseOmpEvents } from "../src/harness/registry.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A host that gives the prepared answers in sequence and keeps the requests. */
function host(answers: string[], files: Record<string, string> = {}) {
  const requests: ExecRequest[] = [];
  const value: TurnHost = {
    async exec(_name, request) {
      requests.push(request);
      return { exitCode: 0, stdout: encoder.encode(answers.shift() ?? ""), stderr: new Uint8Array() };
    },
    async getFile(_name, path) {
      const text = files[path];
      if (text === undefined) throw new SandError("not_found", `no file "${path}"`);
      return encoder.encode(text);
    },
  };
  return { value, requests };
}

const EVENTS = [
  '{"type":"agent_start"}',
  JSON.stringify({
    type: "agent_end",
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "one" }], provider: "p", model: "m", usage: { input: 2, output: 3, cost: { total: 0.5 } } },
      { role: "assistant", content: [{ type: "thinking", text: "x" }, { type: "text", text: "two" }], provider: "p", model: "m", stopReason: "stop", usage: { input: 1, output: 1, cost: { total: 0.25 } } },
    ],
  }),
  "",
].join("\n");

test("parseOmpEvents gives the last answer, the model, and the sum of the usage", () => {
  expect(parseOmpEvents(EVENTS)).toEqual({ text: "two", model: "p/m", usage: { input: 3, output: 4, cost: 0.75 }, error: null });
  expect(parseOmpEvents('{"type":"agent_start"}\n')).toEqual({ text: null, model: null, usage: null, error: null });
});

test("sendTurn gives the prompt on the standard input and returns the turn number", async () => {
  const { value, requests } = host(["started 4\n"]);
  const state = await sendTurn(value, "one", getHarness("omp"), "do the work", { model: "p/m", maxTime: "10m" });
  expect(state).toMatchObject({ turn: 4, status: "running", harness: "omp" });
  expect(decoder.decode(requests[0]!.stdin)).toBe("do the work");
  expect(requests[0]!.env).toMatchObject({ SAND_HARNESS: "omp", SAND_MODEL: "p/m", SAND_MAX_TIME: "10m" });
  expect(requests[0]!.env!.SAND_TURN_SCRIPT).toContain("omp -p --mode json");
});

test("sendTurn refuses a second turn, an empty prompt, and a harness with no turn command", async () => {
  await expect(sendTurn(host(["busy 2\n"]).value, "one", getHarness("omp"), "x")).rejects.toThrow(/turn 2 .* runs now/);
  await expect(sendTurn(host([]).value, "one", getHarness("omp"), "  ")).rejects.toThrow(/empty/);
  await expect(sendTurn(host([]).value, "one", getHarness("claude", { existing: true }), "x")).rejects.toThrow(/no command for a turn/);
});

test("waitTurn asks again while the turn runs, and stops at the time limit", async () => {
  const done = host(["3 running - 2026-01-01T00:00:00Z - omp\n", "3 exited 0 2026-01-01T00:00:00Z 2026-01-01T00:00:09Z omp\n"]);
  expect(await waitTurn(done.value, "one", { stepSeconds: 1 })).toMatchObject({ turn: 3, status: "done", exitCode: 0 });
  expect(done.requests.length).toBe(2);

  const slow = host(["3 running - - - omp\n", "3 running - - - omp\n", "3 running - - - omp\n"]);
  expect((await waitTurn(slow.value, "one", { stepSeconds: 1, timeoutSeconds: 2 }))!.status).toBe("running");
  expect(slow.requests.length).toBe(2);

  expect(await waitTurn(host(["none\n"]).value, "one")).toBeNull();
});

test("turnResult joins the state, the answer, and the changes", async () => {
  const { value } = host(
    ["2 exited 0 2026-01-01T00:00:00Z 2026-01-01T00:00:09Z omp\n", "app\t M a.ts\napp\t?? b.ts\n.\t M c.ts\n"],
    { "/state/home/.sand/turns/2/events.jsonl": EVENTS },
  );
  expect(await turnResult(value, "one", getHarness)).toEqual({
    turn: 2,
    status: "done",
    exitCode: 0,
    harness: "omp",
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T00:00:09Z",
    text: "two",
    model: "p/m",
    usage: { input: 3, output: 4, cost: 0.75 },
    error: null,
    uncommitted: [
      { dir: "/workspace/app", files: [" M a.ts", "?? b.ts"] },
      { dir: "/workspace", files: [" M c.ts"] },
    ],
  });
});

test("turnResult shows the error output for a turn that failed or that is lost", async () => {
  const failed = host(["1 exited 3 a b omp\n", ""], { "/state/home/.sand/turns/1/stderr": "line 1\nthe cost limit\n" });
  expect(await turnResult(failed.value, "one", getHarness)).toMatchObject({ status: "failed", exitCode: 3, error: "line 1\nthe cost limit" });
  const lost = host(["1 lost - a - omp\n", ""]);
  expect(await turnResult(lost.value, "one", getHarness)).toMatchObject({ status: "lost", error: "the process of the turn is gone" });
});
