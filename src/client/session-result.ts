export type SessionTurnStatus = "done" | "failed" | "running" | "lost" | "needs_input";

export function sessionResultExitCode(status: SessionTurnStatus): number {
  return status === "done" ? 0 : status === "running" ? 3 : status === "needs_input" ? 4 : 1;
}

export function sessionWaitExitCode(status: SessionTurnStatus, timedOut: boolean): number {
  return timedOut ? 124 : status === "done" ? 0 : status === "needs_input" ? 4 : 1;
}
