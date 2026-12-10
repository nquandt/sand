import { expect, test } from "bun:test";
import { sessionResultExitCode, sessionWaitExitCode } from "../src/client/session-result.ts";

test("result and wait exit codes distinguish success, failure, running, lost, and timeout", () => {
  expect(sessionResultExitCode("done")).toBe(0);
  expect(sessionResultExitCode("failed")).toBe(1);
  expect(sessionResultExitCode("lost")).toBe(1);
  expect(sessionResultExitCode("running")).toBe(3);
  expect(sessionWaitExitCode("done", false)).toBe(0);
  expect(sessionWaitExitCode("failed", false)).toBe(1);
  expect(sessionWaitExitCode("lost", false)).toBe(1);
  expect(sessionWaitExitCode("running", true)).toBe(124);
});
