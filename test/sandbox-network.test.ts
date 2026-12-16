import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecRequest, ExecResult } from "../src/contract/types.ts";
import {
  DEFAULT_NETWORK_WAIT,
  NETWORK_UNREACHABLE_EXIT,
  NETWORK_UNRESOLVED_EXIT,
  NETWORK_WAIT_MS,
  NETWORK_WAIT_SCRIPT,
  networkWaitArgv,
  waitForNetwork,
} from "../src/contract/sandbox-network.ts";

/** The network wait of a cloud sandbox (src/contract/sandbox-network.ts): its command, its answers, and its script. */

const empty = new Uint8Array();
const answer = (exitCode: number, stderr = ""): ExecResult => ({ exitCode, stdout: empty, stderr: new TextEncoder().encode(stderr) });

describe("waitForNetwork", () => {
  test("one exec with the host, the URL, the bound and the pause as arguments, never as shell text", async () => {
    const seen: ExecRequest[] = [];
    const result = await waitForNetwork(async (request) => (seen.push(request), answer(0)), "https://control.example:8443/base", { timeoutMs: 4_500, intervalMs: 200 });
    expect(result).toEqual({ state: "ready" });
    expect(seen).toEqual([{ argv: ["sh", "-c", NETWORK_WAIT_SCRIPT, "sh", "control.example", "https://control.example:8443/base", "5", "0.2"], cwd: "/tmp", timeoutMs: 19_500 }]);
  });

  test("the default bound is NETWORK_WAIT_MS", () => {
    expect(DEFAULT_NETWORK_WAIT.timeoutMs).toBe(NETWORK_WAIT_MS);
    expect(networkWaitArgv("https://control.example").slice(4)).toEqual(["control.example", "https://control.example", "60", "1"]);
  });

  test("a time-out names the host and the bound", async () => {
    const wait = { timeoutMs: 2_000, intervalMs: 500 };
    expect(await waitForNetwork(async () => answer(NETWORK_UNRESOLVED_EXIT), "https://control.example", wait)).toEqual({
      state: "timeout", message: "The sandbox network was not ready: control.example did not resolve within 2 s.",
    });
    expect(await waitForNetwork(async () => answer(NETWORK_UNREACHABLE_EXIT), "https://control.example", wait)).toEqual({
      state: "timeout", message: "The sandbox network was not ready: control.example resolved, but no connection to it opened within 2 s.",
    });
  });

  test("a check that does not run is not a time-out", async () => {
    expect(await waitForNetwork(async () => answer(127, "sh: not found\n"), "https://control.example")).toEqual({
      state: "unchecked", message: "The network check of the sandbox did not run (sh: not found); Sand goes on.",
    });
  });

  test("an exec that throws (an error of the exec API) is not a time-out and does not stop the steps", async () => {
    expect(await waitForNetwork(async () => { throw new Error("azure: a command failed: HTTP 502"); }, "https://control.example")).toEqual({
      state: "unchecked", message: "The network check of the sandbox did not run (azure: a command failed: HTTP 502); Sand goes on.",
    });
  });
});

/**
 * The script itself, in a real shell, with shell functions for getent, curl, date and sleep: the clock is a counter
 * (each `date` call is one second later), and `sleep` waits for nothing. Thus each case is exact and takes no time.
 */
describe("the wait script", () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-network-wait-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const shell = Bun.which("sh");

  /** `getentOkFrom`: the first check (1-based) at which the name resolves; 0: never. `curlExits`: per check, the last one stays. */
  const run = (input: { getentOkFrom: number; curlExits: number[]; limit: number }) => {
    const state = join(dir, `case-${crypto.randomUUID()}`).replaceAll("\\", "/");
    writeFileSync(`${state}.clock`, "1000");
    writeFileSync(`${state}.checks`, "0");
    writeFileSync(`${state}.sleeps`, "0");
    const stubs = [
      `S=${state}`,
      `count() { n=$(cat "$S.$1"); n=$((n + 1)); echo "$n" >"$S.$1"; echo "$n"; }`,
      `date() { n=$(cat "$S.clock"); echo $((n + 1)) >"$S.clock"; echo "$n"; }`,
      `sleep() { count sleeps >/dev/null; }`,
      `getent() { n=$(count checks); [ ${input.getentOkFrom} -gt 0 ] && [ "$n" -ge ${input.getentOkFrom} ]; }`,
      `curl() { set -- ${input.curlExits.join(" ")}; i=$(cat "$S.checks"); while [ "$i" -gt 1 ] && [ $# -gt 1 ]; do shift; i=$((i - 1)); done; return "$1"; }`,
    ].join("\n");
    const result = Bun.spawnSync([shell!, "-c", `${stubs}\n${NETWORK_WAIT_SCRIPT}`, "sh", "control.example", "https://control.example", String(input.limit), "1"], { stdout: "pipe", stderr: "pipe" });
    return { exitCode: result.exitCode, checks: Number(readFileSync(`${state}.checks`, "utf8")), sleeps: Number(readFileSync(`${state}.sleeps`, "utf8")) };
  };

  test.skipIf(!shell)("ready at once: no pause", () => {
    expect(run({ getentOkFrom: 1, curlExits: [0], limit: 60 })).toEqual({ exitCode: 0, checks: 1, sleeps: 0 });
  });

  test.skipIf(!shell)("a TLS or HTTP error of the request is a reached host", () => {
    expect(run({ getentOkFrom: 1, curlExits: [60], limit: 60 })).toEqual({ exitCode: 0, checks: 1, sleeps: 0 });
  });

  test.skipIf(!shell)("the name resolves at the third check: two pauses, then ready", () => {
    expect(run({ getentOkFrom: 3, curlExits: [0], limit: 60 })).toEqual({ exitCode: 0, checks: 3, sleeps: 2 });
  });

  test.skipIf(!shell)("a connection that opens at the second check after the name: ready", () => {
    expect(run({ getentOkFrom: 1, curlExits: [7, 0], limit: 60 })).toEqual({ exitCode: 0, checks: 2, sleeps: 1 });
  });

  test.skipIf(!shell)("a name that never resolves ends at the bound with NETWORK_UNRESOLVED_EXIT", () => {
    // The clock: 1000 at the start (end 1003), then one second for each check.
    const result = run({ getentOkFrom: 0, curlExits: [0], limit: 3 });
    expect(result.exitCode).toBe(NETWORK_UNRESOLVED_EXIT);
    expect(result.checks).toBe(3);
    expect(result.sleeps).toBe(2);
  });

  test.skipIf(!shell)("a name that resolves but no connection opens ends with NETWORK_UNREACHABLE_EXIT", () => {
    expect(run({ getentOkFrom: 1, curlExits: [7], limit: 3 }).exitCode).toBe(NETWORK_UNREACHABLE_EXIT);
    expect(run({ getentOkFrom: 1, curlExits: [28], limit: 3 }).exitCode).toBe(NETWORK_UNREACHABLE_EXIT);
  });

  test.skipIf(!shell)("curl with no name (exit 6) counts as not resolved", () => {
    expect(run({ getentOkFrom: 1, curlExits: [6], limit: 3 }).exitCode).toBe(NETWORK_UNRESOLVED_EXIT);
  });
});
