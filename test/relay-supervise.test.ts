import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

// The supervisor of the relay container (images/relay/relay-supervise; docs/docker-design.md, "The idle stop of the
// relay"). It runs with a virtual clock: the sleep command of the test adds its seconds to a clock file and, at given
// times, replaces the connection table. Thus each test is a fixed sequence of checks, with no wait on a real time.

const SCRIPT = join(import.meta.dir, "..", "images", "relay", "relay-supervise");

/** A line of /proc/net/tcp: local port and state in hexadecimal. */
function row(index: number, port: string, state: string): string {
  return `  ${index}: 0400000A:${port} 0500000A:C350 ${state} 00000000:00000000 00:00000000 00000000     0        0 ${1000 + index} 1 0000000000000000 20 4 30 10 -1`;
}
const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
/** The listening socket of the relay and of the metrics: never a client. */
const LISTEN = [row(0, "0050", "0A"), row(1, "2382", "0A")];
const table = (...rows: string[]) => [HEAD, ...LISTEN, ...rows].join("\n") + "\n";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Run the supervisor. `tables`: the connection table from a time on (seconds since the start). The fake relay writes
 * "start" and "term" to its log and runs until a TERM (or exits at once with `relayExit`).
 */
async function supervise(options: { idle: number; check: number; tables: Record<number, string>; relayExit?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "relay-supervise-"));
  dirs.push(dir);
  const p = (name: string) => join(dir, name).replaceAll("\\", "/");
  writeFileSync(p("clock"), "0\n");
  writeFileSync(p("tcp"), options.tables[0] ?? table());
  for (const [at, text] of Object.entries(options.tables)) writeFileSync(p(`tcp.${at}`), text);
  writeFileSync(
    p("sleep.sh"),
    // "read", not "$(cat ...)": no process more for each check.
    `read t < ${p("clock")}; t=$((t + $1)); echo $t > ${p("clock")}; if [ -f ${p("tcp")}.$t ]; then cp ${p("tcp")}.$t ${p("tcp")}; fi\n`,
  );
  writeFileSync(
    p("relay.sh"),
    options.relayExit !== undefined
      ? `echo start >> ${p("relay.log")}; exit ${options.relayExit}\n`
      : // One sleep for the whole run (a sleep of 1 s in a loop started a process each second); the trap ends it.
        `trap 'kill $s 2>/dev/null; echo term >> ${p("relay.log")}; exit 0' TERM\necho start >> ${p("relay.log")}\nsleep 100000 & s=$!\nwait $s\n`,
  );
  const child = Bun.spawn(["sh", SCRIPT], {
    env: {
      ...process.env,
      RELAY_IDLE_SECONDS: String(options.idle),
      RELAY_CHECK_SECONDS: String(options.check),
      RELAY_CLOCK: `cat ${p("clock")}`,
      RELAY_SLEEP: `sh ${p("sleep.sh")}`,
      RELAY_TCP: p("tcp"),
      RELAY_CMD: `sh ${p("relay.sh")}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const relayLog = (() => {
    try {
      return readFileSync(p("relay.log"), "utf8").trim().split(/\r?\n/);
    } catch {
      return [];
    }
  })();
  return { code, stdout, stderr, at: Number(readFileSync(p("clock"), "utf8").trim()), relayLog };
}

// Each check starts about six processes (sh, cat, awk): about 0.3 s on Windows (Git Bash), and more on a busy computer.
// The tests use few checks (a check period of 30 s with the virtual clock): seven checks did not end in 30 s there.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

describe("the relay supervisor", () => {
  test("with no client connection it stops the relay after the idle time and exits 0", async () => {
    const result = await supervise({ idle: 60, check: 30, tables: { 0: table() } });
    expect(result.code).toBe(0);
    expect(result.at).toBe(60);
    expect(result.relayLog).toEqual(["start", "term"]);
    expect(result.stdout).toContain("no connection for 60 s");
  });

  test("a client connection keeps it; the idle time counts from the last check that saw one", async () => {
    // A client from 30 s to 60 s: the last check that sees it is at 30 s, thus the stop is at 30 + 60 (not at 60, the
    // idle time from the start, and not at 120, the idle time from the first check with no client). Three checks.
    const result = await supervise({
      idle: 60,
      check: 30,
      tables: { 0: table(), 30: table(row(2, "0050", "01")), 60: table() },
    });
    expect(result.code).toBe(0);
    expect(result.at).toBe(90);
    expect(result.relayLog).toEqual(["start", "term"]);
  });

  test("listening sockets, closing connections and other ports are not clients", async () => {
    // 06 TIME_WAIT on the relay port, 01 on the metrics port 9090 (0x2382): no client of the relay.
    const result = await supervise({ idle: 60, check: 30, tables: { 0: table(row(2, "0050", "06"), row(3, "2382", "01")) } });
    expect(result.code).toBe(0);
    expect(result.at).toBe(60);
  });

  test("the relay that ends by itself is a failure: the container exits non-zero for a restart", async () => {
    const result = await supervise({ idle: 1_000_000, check: 15, tables: { 0: table() }, relayExit: 0 });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ended by itself");
    const failed = await supervise({ idle: 1_000_000, check: 15, tables: { 0: table() }, relayExit: 3 });
    expect(failed.code).toBe(3);
  });

  // A stop of the container group sends SIGTERM to the supervisor (PID 1). Windows has no such signal for sh.
  test.skipIf(process.platform === "win32")("SIGTERM goes to the relay, and the supervisor exits 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-supervise-"));
    dirs.push(dir);
    const log = join(dir, "relay.log");
    writeFileSync(join(dir, "relay.sh"), `trap 'echo term >> ${log}; exit 0' TERM
echo relay-started
while :; do sleep 1 & wait $!; done
`);
    // The sleep of the supervisor says when it runs: "sleeping" comes from the sleep process after the fork, so the
    // supervisor is past its fork when the TERM comes (the steady state of a container that runs).
    writeFileSync(join(dir, "sleep.sh"), `echo sleeping
exec sleep "$1"
`);
    const child = Bun.spawn(["sh", SCRIPT], {
      env: {
        ...process.env,
        RELAY_IDLE_SECONDS: "100000",
        RELAY_CHECK_SECONDS: "100000",
        RELAY_SLEEP: `sh ${join(dir, "sleep.sh")}`,
        RELAY_CMD: `sh ${join(dir, "relay.sh")}`,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    // The event: the three lines are out (the relay set its trap, the supervisor set its trap and its sleep runs).
    const reader = child.stdout.getReader();
    let text = "";
    while (!(text.includes("relay-started") && text.includes("the relay runs") && text.includes("sleeping"))) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    expect(readFileSync(log, "utf8").trim()).toBe("term");
  });

  test("an idle time that is not a number is refused", async () => {
    const result = await supervise({ idle: Number.NaN, check: 15, tables: { 0: table() } });
    expect(result.code).toBe(2);
    expect(result.relayLog).toEqual([]);
  });
});
