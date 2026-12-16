// The network wait of a new or started cloud sandbox: before the first step that needs the network (the Azure sign-in,
// the clones), Sand makes sure that the sandbox can resolve and reach the host of the control plane (the Git proxy of
// its gitconfig). A fresh sandbox can run commands before its name resolution is ready: a clone at that time failed
// with "Could not resolve host". One exec runs the whole wait in the sandbox shell, with a total bound.
import type { ExecRequest, ExecResult } from "./types.ts";

/** How long Sand waits for the network of a sandbox at most. */
export const NETWORK_WAIT_MS = 60_000;
/** The pause between two checks in the sandbox. */
export const NETWORK_WAIT_INTERVAL_MS = 1_000;
/** The exit code of the wait script: the host does not resolve at the end of the bound. */
export const NETWORK_UNRESOLVED_EXIT = 124;
/** The exit code of the wait script: the host resolves, but no connection to it opens at the end of the bound. */
export const NETWORK_UNREACHABLE_EXIT = 125;
/** The most seconds of one request of the check (`curl --max-time`). */
const REQUEST_SECONDS = 5;

export interface NetworkWait {
  /** The total bound of the wait. */
  timeoutMs: number;
  /** The pause between two checks. */
  intervalMs: number;
}

export const DEFAULT_NETWORK_WAIT: NetworkWait = { timeoutMs: NETWORK_WAIT_MS, intervalMs: NETWORK_WAIT_INTERVAL_MS };

/**
 * The wait script: `sh -c NETWORK_WAIT_SCRIPT sh <host> <url> <seconds> <pause>`. Each value is one argument, never
 * shell text. Ready: `getent hosts` resolves the host, and a request to the URL gets past the name and the connection
 * (curl 6: no name, 7: no connection, 28: time-out; any other end, also a TLS error or an HTTP error, is a reached
 * host). An image with no getent checks the name with curl alone; an image with neither cannot be checked (exit 0).
 */
export const NETWORK_WAIT_SCRIPT = [
  'host=$1; url=$2; limit=$3; pause=$4',
  'end=$(( $(date +%s) + limit ))',
  'command -v getent >/dev/null 2>&1 && dns=1 || dns=0',
  'command -v curl >/dev/null 2>&1 && web=1 || web=0',
  '[ "$dns" = 1 ] || [ "$web" = 1 ] || exit 0',
  'while :; do',
  '  resolved=1',
  '  if [ "$dns" = 1 ] && ! getent hosts "$host" >/dev/null 2>&1; then resolved=0; fi',
  '  if [ "$resolved" = 1 ]; then',
  '    [ "$web" = 1 ] || exit 0',
  `    curl --silent --output /dev/null --max-time ${REQUEST_SECONDS} "$url"`,
  '    case $? in 6) resolved=0 ;; 7|28) ;; *) exit 0 ;; esac',
  '  fi',
  '  [ "$(date +%s)" -lt "$end" ] || break',
  '  sleep "$pause"',
  'done',
  `[ "$resolved" = 1 ] && exit ${NETWORK_UNREACHABLE_EXIT}`,
  `exit ${NETWORK_UNRESOLVED_EXIT}`,
].join("\n");

/** The command of the wait for the host of `url`. */
export function networkWaitArgv(url: string, wait: NetworkWait = DEFAULT_NETWORK_WAIT): string[] {
  const host = new URL(url).hostname;
  const seconds = Math.max(1, Math.ceil(wait.timeoutMs / 1000));
  const pause = Math.max(0.1, wait.intervalMs / 1000);
  return ["sh", "-c", NETWORK_WAIT_SCRIPT, "sh", host, url, String(seconds), String(pause)];
}

/**
 * The answer of the wait: `ready`; `timeout` with the text for the transcript (the host and the bound); `unchecked`
 * when the check itself did not run (the steps go on as before, with a line in the log).
 */
export type NetworkWaitResult = { state: "ready" } | { state: "timeout"; message: string } | { state: "unchecked"; message: string };

/** Run the wait in the sandbox: one exec, bounded by `wait.timeoutMs` (and one request) in the sandbox. */
export async function waitForNetwork(
  exec: (request: ExecRequest) => Promise<ExecResult>,
  url: string,
  wait: NetworkWait = DEFAULT_NETWORK_WAIT,
): Promise<NetworkWaitResult> {
  const argv = networkWaitArgv(url, wait);
  const host = argv[4]!;
  const seconds = argv[6]!;
  let result: ExecResult;
  try {
    result = await exec({ argv, cwd: "/tmp", timeoutMs: wait.timeoutMs + (REQUEST_SECONDS + 10) * 1000 });
  } catch (error) {
    // The exec itself failed (an error of the exec API of the backend, or its time-out): the check did not run. This
    // must not stop the steps after it (the clones, the agent), as before the wait existed.
    const detail = (error instanceof Error ? error.message : String(error)).trim().split("\n").at(-1) || "no detail";
    return { state: "unchecked", message: `The network check of the sandbox did not run (${detail}); Sand goes on.` };
  }
  if (result.exitCode === 0) return { state: "ready" };
  if (result.exitCode === NETWORK_UNRESOLVED_EXIT) {
    return { state: "timeout", message: `The sandbox network was not ready: ${host} did not resolve within ${seconds} s.` };
  }
  if (result.exitCode === NETWORK_UNREACHABLE_EXIT) {
    return { state: "timeout", message: `The sandbox network was not ready: ${host} resolved, but no connection to it opened within ${seconds} s.` };
  }
  const detail = new TextDecoder().decode(result.stderr).trim().split("\n").at(-1) || `exit code ${result.exitCode}`;
  return { state: "unchecked", message: `The network check of the sandbox did not run (${detail}); Sand goes on.` };
}
