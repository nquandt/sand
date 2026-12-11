import { expect, test } from "bun:test";
import { ApiError, type PromptWaitAnswer } from "@sand/client-core/api.ts";
import type { SessionPromptRef } from "../src/client/session-prompt.ts";
import type { OpenRequest } from "@sand/client-core/types.ts";
import { waitSessionPrompt, type SessionWaitClient } from "../src/client/session-wait.ts";

const STARTED = "2026-01-01T00:00:00.000Z";
const ref: SessionPromptRef = { sandboxId: "sbx_one", sessionId: "ses_one", promptId: "prm_one", maxTimeMs: 1 };

function answer(status: PromptWaitAnswer["status"], promptStatus: PromptWaitAnswer["prompt"]["status"], bridge = true): PromptWaitAnswer {
  return {
    status,
    bridge,
    sessionStatus: promptStatus === "processing" ? "running" : "idle",
    prompt: {
      id: ref.promptId,
      status: promptStatus,
      startedAt: promptStatus === "processing" ? STARTED : null,
      error: null,
      createdAt: STARTED,
    },
  };
}

test("max-time interrupts only the current processing prompt and waits for interruption", async () => {
  let polls = 0;
  let interrupts = 0;
  let persisted = 0;
  const client: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, timeoutSeconds) {
      polls++;
      if (timeoutSeconds === 0 && polls === 2) return answer("running", "processing");
      if (timeoutSeconds === 0) return answer("running", "processing");
      return answer("interrupted", "canceled");
    },
    async getSession() { return { queue: [{ id: ref.promptId, status: "processing" }] }; },
    async interrupt() { interrupts++; },
  };
  const outcome = await waitSessionPrompt(client, ref, {
    timeoutSeconds: null,
    now: () => Date.parse(STARTED) + 10,
    onMaxTimeExceeded: () => persisted++,
  });
  expect(interrupts).toBe(1);
  expect(outcome.answer.status).toBe("interrupted");
  expect(outcome.maxTimeExceeded).toBe(true);
  expect(persisted).toBe(1);
});
test("max-time treats a no_bridge interrupt as handled and reports bridge_lost", async () => {
  let polls = 0;
  let interrupts = 0;
  const lost = { ...answer("interrupted", "canceled", false), result: { text: null, model: null, usage: null, error: "bridge_lost" } };
  const client: SessionWaitClient = {
    async waitPrompt() {
      polls++;
      return polls >= 3 ? lost : answer("running", "processing", false);
    },
    async getSession() { return { queue: [{ id: ref.promptId, status: "processing" }] }; },
    async interrupt() {
      interrupts++;
      throw new ApiError(409, "no_bridge", "the session has no connected bridge");
    },
  };
  const outcome = await waitSessionPrompt(client, ref, { timeoutSeconds: null, now: () => Date.parse(STARTED) + 10 });
  expect(interrupts).toBe(1);
  expect(outcome.answer.status).toBe("interrupted");
  expect(outcome.answer.result?.error).toBe("bridge_lost");
  expect(outcome.maxTimeExceeded).toBe(false);
});

test("max-time does not interrupt after this prompt already completed", async () => {
  let calls = 0;
  let interrupts = 0;
  const client: SessionWaitClient = {
    async waitPrompt() {
      calls++;
      return calls === 1 ? answer("running", "processing") : answer("done", "completed");
    },
    async getSession() { return { queue: [] }; },
    async interrupt() { interrupts++; },
  };
  const outcome = await waitSessionPrompt(client, ref, { timeoutSeconds: null, now: () => Date.parse(STARTED) + 10 });
  expect(interrupts).toBe(0);

  expect(outcome.answer.status).toBe("done");
  expect(outcome.maxTimeExceeded).toBe(false);
});
test("max-time never interrupts when a different prompt is current", async () => {
  let interrupts = 0;
  const client: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, timeoutSeconds) {
      if (timeoutSeconds === 0) return answer("running", "processing");
      return answer("failed", "failed");
    },
    async getSession() { return { queue: [{ id: "prm_other", status: "processing" }] }; },
    async interrupt() { interrupts++; },
  };
  const outcome = await waitSessionPrompt(client, ref, { timeoutSeconds: null, now: () => Date.parse(STARTED) + 10 });
  expect(interrupts).toBe(0);
  expect(outcome.answer.status).toBe("failed");
});

test("a queued prompt with no bridge warns once and becomes lost after five minutes", async () => {
  let clock = Date.parse(STARTED);
  let warnings = 0;
  const client: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, timeoutSeconds) {
      clock += timeoutSeconds * 1000;
      return answer("running", "queued", false);
    },
    async getSession() { return { queue: [{ id: ref.promptId, status: "queued" }] }; },
    async interrupt() { throw new Error("must not interrupt a queued prompt"); },
  };
  const outcome = await waitSessionPrompt(client, ref, { timeoutSeconds: null, now: () => clock, onNoBridge: () => warnings++ });
  expect(outcome.lost).toBe(true);
  expect(outcome.maxTimeExceeded).toBe(false);
  expect(warnings).toBe(1);
});

// A reference without a max time, so that only the --timeout and the transient retries shape the outcome.
const unlimited: SessionPromptRef = { sandboxId: ref.sandboxId, sessionId: ref.sessionId, promptId: ref.promptId };

test("a 502, 503, or 504 answer is tried again with 1, 2, 4, then 10 second waits", async () => {
  let clock = Date.parse(STARTED);
  const sleeps: number[] = [];
  let calls = 0;
  const client: SessionWaitClient = {
    async waitPrompt() {
      calls++;
      if (calls <= 5) throw new ApiError(504, "error", "stream timeout");
      return answer("done", "completed");
    },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  const outcome = await waitSessionPrompt(client, ref, {
    timeoutSeconds: null,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  expect(outcome.answer.status).toBe("done");
  expect(sleeps).toEqual([1000, 2000, 4000, 10000, 10000]);
  expect(calls).toBe(6);
});

test("a network failure is tried again, and a 404 ends the wait at once", async () => {
  let clock = Date.parse(STARTED);
  let calls = 0;
  const flaky: SessionWaitClient = {
    async waitPrompt() {
      calls++;
      if (calls === 1) throw new TypeError("The socket connection was closed unexpectedly.");
      return answer("done", "completed");
    },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  const outcome = await waitSessionPrompt(flaky, ref, { timeoutSeconds: null, now: () => clock, sleep: async (ms) => { clock += ms; } });
  expect(outcome.answer.status).toBe("done");
  expect(calls).toBe(2);

  const missing: SessionWaitClient = {
    async waitPrompt() { throw new ApiError(404, "not_found", "no such prompt"); },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  await expect(waitSessionPrompt(missing, ref, { timeoutSeconds: null, now: () => clock, sleep: async () => { throw new Error("a 404 must not be retried"); } })).rejects.toMatchObject({ status: 404 });
});

test("the --timeout ends the retries and reports the last status of the wait", async () => {
  let clock = Date.parse(STARTED);
  let calls = 0;
  const client: SessionWaitClient = {
    async waitPrompt() {
      calls++;
      if (calls === 1) return answer("running", "processing");
      throw new ApiError(503, "error", "unavailable");
    },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  const outcome = await waitSessionPrompt(client, unlimited, { timeoutSeconds: 3, now: () => clock, sleep: async (ms) => { clock += ms; } });
  expect(outcome.timedOut).toBe(true);
  expect(outcome.answer.status).toBe("running");
  expect(clock - Date.parse(STARTED)).toBe(3000);
});

test("without any answer, the --timeout ends the retries with the last transient failure", async () => {
  let clock = Date.parse(STARTED);
  const client: SessionWaitClient = {
    async waitPrompt() { throw new ApiError(504, "error", "stream timeout"); },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  await expect(waitSessionPrompt(client, unlimited, { timeoutSeconds: 2, now: () => clock, sleep: async (ms) => { clock += ms; } })).rejects.toMatchObject({ status: 504 });
  expect(clock - Date.parse(STARTED)).toBe(2000);
});

test("each long poll asks for the server cap at most, and for the time left of the --timeout", async () => {
  let clock = Date.parse(STARTED);
  const asked: number[] = [];
  const client: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, timeoutSeconds) {
      asked.push(timeoutSeconds);
      clock += timeoutSeconds * 1000;
      return answer("running", "processing");
    },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  const outcome = await waitSessionPrompt(client, unlimited, { timeoutSeconds: 70, now: () => clock, sleep: async () => {} });
  expect(outcome.timedOut).toBe(true);
  expect(asked).toEqual([0, 25, 25, 20]);
  expect(clock - Date.parse(STARTED)).toBe(70_000);
});

test("the --timeout ends the wait after a max-time interrupt, even while the prompt keeps running", async () => {
  let clock = Date.parse(STARTED) + 10;
  let interrupts = 0;
  const client: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, timeoutSeconds) {
      clock += timeoutSeconds * 1000;
      return answer("running", "processing");
    },
    async getSession() { return { queue: [{ id: ref.promptId, status: "processing" }] }; },
    async interrupt() { interrupts++; },
  };
  const outcome = await waitSessionPrompt(client, ref, { timeoutSeconds: 2, now: () => clock, sleep: async () => {} });
  expect(interrupts).toBe(1);
  expect(outcome.timedOut).toBe(true);
  expect(outcome.maxTimeExceeded).toBe(false);
});

const openQuestion: OpenRequest = {
  id: "req_one", sessionId: ref.sessionId, promptId: ref.promptId,
  request: { id: "req_one", kind: "question", title: "Choose", questions: [{ id: "q1", text: "Choose", options: ["A", "B"], multiSelect: false }] },
  status: "open", resolvedBy: null, resolution: null, createdAt: STARTED, resolvedAt: null,
};

test("an open request returns immediately, while an old server response still waits", async () => {
  let inputPolls = 0;
  const withInput: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, _timeoutSeconds, untilInput) {
      expect(untilInput).toBe(true);
      inputPolls++;
      return { ...answer("running", "processing"), needsInput: true, parked: false, requests: [openQuestion] };
    },
    async getSession() { throw new Error("must not read the snapshot while waiting for input"); },
    async interrupt() { throw new Error("must not interrupt while waiting for input"); },
  };
  const inputOutcome = await waitSessionPrompt(withInput, unlimited, { timeoutSeconds: null });
  expect(inputOutcome.answer.needsInput).toBe(true);
  expect(inputOutcome.timedOut).toBe(false);
  expect(inputPolls).toBe(1);

  let calls = 0;
  const oldServer: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, timeoutSeconds, untilInput) {
      expect(untilInput).toBe(true);
      calls++;
      return calls === 1 ? answer("running", "processing") : answer("done", "completed");
    },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  const oldOutcome = await waitSessionPrompt(oldServer, unlimited, { timeoutSeconds: null });
  expect(oldOutcome.answer.status).toBe("done");
  expect(calls).toBe(2);
});

test("through-input reports each request ID once and keeps waiting", async () => {
  let calls = 0;
  const displayed: string[][] = [];
  const client: SessionWaitClient = {
    async waitPrompt(_sessionId, _promptId, _timeoutSeconds, untilInput) {
      expect(untilInput).toBe(true);
      calls++;
      if (calls < 3) return { ...answer("running", "processing"), needsInput: true, requests: [openQuestion] };
      return answer("done", "completed");
    },
    async getSession() { return undefined; },
    async interrupt() { throw new Error("must not interrupt"); },
  };
  const outcome = await waitSessionPrompt(client, unlimited, { timeoutSeconds: null, throughInput: true, onInput: (requests) => displayed.push(requests.map((request) => request.id)) });
  expect(outcome.answer.status).toBe("done");
  expect(displayed).toEqual([["req_one"]]);
  expect(calls).toBe(3);
});
