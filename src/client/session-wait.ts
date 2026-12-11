import { ApiError, type PromptWaitAnswer } from "@sand/client-core/api.ts";
import type { OpenRequest } from "@sand/client-core/types.ts";
import { SESSION_PROMPT_WAIT_MAX_SECONDS } from "../contract/session.ts";
import type { SessionPromptRef } from "./session-prompt.ts";

/** A bounded poll of one prompt in the shared session. */
export interface SessionWaitOutcome {
  answer: PromptWaitAnswer;
  timedOut: boolean;
  maxTimeExceeded: boolean;
  lost: boolean;
}

export interface SessionWaitOptions {
  timeoutSeconds: number | null;
  onNoBridge?: () => void;
  /** Keep waiting after requests and print only newly opened requests. */
  throughInput?: boolean;
  onInput?: (requests: OpenRequest[]) => void;
  onMaxTimeExceeded?: () => void;
  /** Called before a transient failure is tried again; `waitMs` is the wait before that try. */
  onRetry?: (error: unknown, waitMs: number) => void;
  /** Clock seam for deterministic tests; production uses Date.now. */
  now?: () => number;
  /** Sleep seam for deterministic tests; production uses Bun.sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export interface SessionWaitClient {
  waitPrompt(sessionId: string, promptId: string, timeoutSeconds: number, untilInput?: boolean): Promise<PromptWaitAnswer>;
  getSession(sessionId: string): Promise<{ queue: { id: string; status: string }[] } | undefined>;
  interrupt(sessionId: string): Promise<void>;
}

/** The waits between tries of a transient failure, in ms. The last value repeats. */
export const TRANSIENT_RETRY_MS = [1_000, 2_000, 4_000, 10_000];

const TRANSIENT_STATUS = new Set([502, 503, 504]);
const NETWORK_ERROR_CODES: Record<string, true> = { ECONNRESET: true, ECONNREFUSED: true, ECONNABORTED: true, EPIPE: true, ETIMEDOUT: true, ENOTFOUND: true, EAI_AGAIN: true };
/** Returned by a call that the --timeout ended while it was retried. */
const TIMED_OUT = Symbol("timed out");

/**
 * A failure that another try can fix: the ingress answered 502, 503, or 504 (a long poll that it ended), or the
 * network failed. Bun reports a failed fetch, a reset, or a closed socket as a TypeError. Other answers are final.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof ApiError) return TRANSIENT_STATUS.has(error.status);
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && NETWORK_ERROR_CODES[code] === true) return true;
  return error instanceof TypeError && /fetch|socket|connect|reset|closed|network/i.test(error.message);
}

/** Wait for one prompt; a session-wide interrupt is sent only while this prompt remains current. */
export async function waitSessionPrompt(
  api: SessionWaitClient,
  ref: SessionPromptRef,
  options: SessionWaitOptions,
): Promise<SessionWaitOutcome> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const timeoutDeadline = options.timeoutSeconds === null ? null : now() + options.timeoutSeconds * 1000;
  const remaining = (): number => (timeoutDeadline === null ? Number.POSITIVE_INFINITY : timeoutDeadline - now());

  let failures = 0;
  let lastError: unknown;
  // Runs one call. A transient failure waits and runs it again until the --timeout ends.
  // A 401 (the access token expired during a long wait) runs it again one time: the client gets a new token
  // after a 401 (ControlClient.sessionApi). A second 401 in a row is final.
  const call = async <T>(run: () => Promise<T>): Promise<T | typeof TIMED_OUT> => {
    let renewed = false;
    for (;;) {
      try {
        const value = await run();
        failures = 0;
        return value;
      } catch (error) {
        if (error instanceof ApiError && error.status === 401 && !renewed) {
          renewed = true;
          continue;
        }
        if (!isTransientError(error)) throw error;
        lastError = error;
        if (remaining() <= 0) return TIMED_OUT;
        const waitMs = Math.min(TRANSIENT_RETRY_MS[Math.min(failures, TRANSIENT_RETRY_MS.length - 1)]!, remaining());
        failures++;
        options.onRetry?.(error, waitMs);
        await sleep(waitMs);
        if (remaining() <= 0) return TIMED_OUT;
      }
    }
  };

  const first = await call(() => api.waitPrompt(ref.sessionId, ref.promptId, 0, true));
  // No answer at all before the --timeout ended: there is no status to report, so the failure is the result.
  if (first === TIMED_OUT) throw lastError;
  let answer = first;
  let maxTimeInterruptSent = false;
  let maxTimeDeadlinePassed = false;
  let queuedWithoutBridgeSince: number | null = null;
  let bridgeWarningPrinted = false;
  const seenRequests = new Set<string>();
  for (;;) {
    if (answer.status !== "running") {
      const maxTimeExceeded = maxTimeInterruptSent && (answer.status === "interrupted" || answer.status === "cancelled") && answer.result?.error !== "bridge_lost";
      if (maxTimeExceeded) options.onMaxTimeExceeded?.();
      return { answer, timedOut: false, maxTimeExceeded, lost: false };
    }
    const requests = answer.requests ?? [];
    const needsInput = answer.needsInput === true || requests.length > 0;
    if (needsInput) {
      if (!options.throughInput) return { answer, timedOut: false, maxTimeExceeded: false, lost: false };
      const fresh = requests.filter((request) => {
        if (seenRequests.has(request.id)) return false;
        seenRequests.add(request.id);
        return true;
      });
      if (fresh.length > 0) options.onInput?.(fresh);
    }
    const at = now();
    if (answer.prompt.status === "queued" && !answer.bridge) {
      if (queuedWithoutBridgeSince === null) {
        const createdAt = Date.parse(answer.prompt.createdAt);
        queuedWithoutBridgeSince = Number.isFinite(createdAt) ? createdAt : at;
      }
      const noBridgeFor = at - queuedWithoutBridgeSince;
      if (noBridgeFor >= 60_000 && !bridgeWarningPrinted) {
        options.onNoBridge?.();
        bridgeWarningPrinted = true;
      }
      if (noBridgeFor >= 5 * 60_000) return { answer, timedOut: false, maxTimeExceeded: false, lost: true };
    } else {
      queuedWithoutBridgeSince = null;
    }

    const startedAt = answer.prompt.startedAt === null ? Number.NaN : Date.parse(answer.prompt.startedAt);
    const maxTimeDeadline = maxTimeDeadlinePassed || ref.maxTimeMs === undefined || !Number.isFinite(startedAt) ? null : startedAt + ref.maxTimeMs;
    if (maxTimeDeadline !== null && at >= maxTimeDeadline && !maxTimeInterruptSent) {
      // Interrupt is session-wide. Re-read both the prompt and the queue immediately before sending it.
      const latest = await call(() => api.waitPrompt(ref.sessionId, ref.promptId, 0, true));
      if (latest !== TIMED_OUT && (latest.needsInput === true || (latest.requests?.length ?? 0) > 0)) {
        answer = latest;
        continue;
      }
      const snapshot = latest === TIMED_OUT ? TIMED_OUT : await call(() => api.getSession(ref.sessionId));
      if (latest === TIMED_OUT || snapshot === TIMED_OUT) return { answer, timedOut: true, maxTimeExceeded: false, lost: false };
      const current = latest.prompt.status === "processing" && snapshot?.queue.some((entry) => entry.id === ref.promptId && entry.status === "processing");
      answer = latest;
      if (!current) {
        maxTimeDeadlinePassed = true;
        continue;
      }
      try {
        // One more try after a 401: the client has a new token then.
        await api.interrupt(ref.sessionId).catch((error: unknown) => {
          if (error instanceof ApiError && error.status === 401) return api.interrupt(ref.sessionId);
          throw error;
        });
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409 && error.code === "no_bridge")) throw error;
      }
      maxTimeInterruptSent = true;
      continue;
    }
    // The --timeout ends the command even after a max-time interrupt: the prompt may not end after it.
    if (timeoutDeadline !== null && at >= timeoutDeadline) return { answer, timedOut: true, maxTimeExceeded: false, lost: false };

    const deadlines = [
      timeoutDeadline,
      maxTimeDeadline,
      queuedWithoutBridgeSince === null ? null : queuedWithoutBridgeSince + 5 * 60_000,
    ].filter((deadline): deadline is number => deadline !== null);
    const next = deadlines.length === 0 ? null : Math.min(...deadlines);
    // A poll asks for the server cap at most, and for the whole seconds left before the next deadline (rounded up).
    const pollSeconds = next === null ? SESSION_PROMPT_WAIT_MAX_SECONDS : Math.min(SESSION_PROMPT_WAIT_MAX_SECONDS, Math.max(1, Math.ceil((next - at) / 1000)));
    const polled = await call(() => api.waitPrompt(ref.sessionId, ref.promptId, pollSeconds, true));
    if (polled === TIMED_OUT) return { answer, timedOut: true, maxTimeExceeded: false, lost: false };
    answer = polled;
  }
}
