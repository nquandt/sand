/**
 * The activity timeline of a sandbox (docs/research/notes-sandbox-activity-timeline.md, slice 1): the control plane
 * writes `sandbox.lifecycle` rows next to its audit rows, and `startup.step` rows around each step of a start. The
 * timeline is not the audit: it is for the owner of the sandbox to read, thus each text is redacted and short.
 */
import { redactSecrets } from "./redact.ts";

/** The most lines of one step; a longer log keeps its tail (decision of the owner, section 2). */
export const MAX_STEP_LINES = 200;
/** The most bytes of the lines of one step. */
export const MAX_STEP_BYTES = 16 * 1024;
/** The most characters of the message of a step. */
const MAX_MESSAGE = 1500;

/** The row types of slice 1. A later slice adds `git.push`, `git.push.refused`, and `session.link`. */
export type ActivityType = "sandbox.lifecycle" | "startup.step";

/** What a lifecycle row tells. `remove`: the control plane removed the compute (the record stays). */
export type LifecycleAction = "create" | "start" | "stop" | "retire" | "recreate" | "remove";

/** The kind of a start: a new sandbox, a start of a stopped sandbox, or new compute for a retired or lost one. */
export type RunKind = "create" | "start" | "recreate";

export type StepState = "started" | "done" | "failed";

/** Write one row. The caller catches nothing: `ActivityRun` and `lifecycleRow` do not let a failed write stop a start. */
export type ActivityWriter = (type: ActivityType, data: Record<string, unknown>) => Promise<void>;

/** The redacted text, at most `max` characters. */
export function cleanText(text: string, max = MAX_MESSAGE): string {
  const out = redactSecrets(text).trim();
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

/**
 * The lines of a step, redacted, with no empty lines at the end, and at most MAX_STEP_LINES lines and MAX_STEP_BYTES
 * bytes: a longer log keeps its tail, and the first line then tells how many lines are not there.
 */
export function limitLines(lines: readonly string[]): string[] {
  const clean = lines.flatMap((line) => line.split(/\r?\n/)).map((line) => redactSecrets(line).replace(/\s+$/, ""));
  while (clean.length > 0 && clean[clean.length - 1] === "") clean.pop();
  const out: string[] = [];
  let bytes = 0;
  for (let i = clean.length - 1; i >= 0 && out.length < MAX_STEP_LINES; i--) {
    let line = clean[i]!;
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > MAX_STEP_BYTES) {
      if (out.length > 0) break;
      // One line longer than the limit: its end.
      line = `…${line.slice(-(MAX_STEP_BYTES / 4))}`;
    }
    bytes += Buffer.byteLength(line) + 1;
    out.unshift(line);
  }
  const lost = clean.length - out.length;
  if (lost > 0) out.unshift(`(${lost} earlier ${lost === 1 ? "line" : "lines"} not kept)`);
  return out;
}

/** What a step can do while it runs. */
export interface StepLog {
  /** Add a line to the log of the step. `error`: the step fails at its end, with this line as its message. */
  line(text: string, level?: "info" | "error"): void;
}

/** The steps of one start of a sandbox, with one run ID (section 6: `runId` groups the steps of one start). */
export class ActivityRun {
  readonly runId: string;

  constructor(
    private readonly write: ActivityWriter,
    readonly kind: RunKind,
    private readonly now: () => Date = () => new Date(),
    runId?: string,
  ) {
    this.runId = runId ?? `run_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  }

  /**
   * Run a step: a `started` row, then `done` or `failed` with the time, the message, and the log lines. An error of `fn`
   * goes to the caller after the `failed` row. A failed write of a row goes only to the error output of the service.
   */
  async step<T>(step: string, fn: (log: StepLog) => Promise<T>): Promise<T> {
    const lines: string[] = [];
    let failure: string | undefined;
    const log: StepLog = {
      line: (text, level = "info") => {
        lines.push(text);
        if (level === "error") failure = text;
      },
    };
    await this.row(step, "started", {});
    const start = this.now().getTime();
    try {
      const result = await fn(log);
      await this.row(step, failure === undefined ? "done" : "failed", {
        ms: this.now().getTime() - start,
        ...(failure !== undefined ? { message: cleanText(failure) } : {}),
        ...(lines.length ? { lines: limitLines(lines) } : {}),
      });
      return result;
    } catch (error) {
      await this.row(step, "failed", {
        ms: this.now().getTime() - start,
        message: cleanText(error instanceof Error ? error.message : String(error)),
        ...(lines.length ? { lines: limitLines(lines) } : {}),
      });
      throw error;
    }
  }

  private async row(step: string, state: StepState, extra: Record<string, unknown>): Promise<void> {
    await safeWrite(this.write, "startup.step", { runId: this.runId, run: this.kind, step, source: "control", state, ...extra });
  }
}

/** A `sandbox.lifecycle` row. */
export async function lifecycleRow(
  write: ActivityWriter,
  action: LifecycleAction,
  actor: string,
  extra: { automatic?: boolean; message?: string } = {},
): Promise<void> {
  await safeWrite(write, "sandbox.lifecycle", {
    action,
    actor,
    ...(extra.automatic ? { automatic: true } : {}),
    ...(extra.message ? { message: cleanText(extra.message) } : {}),
  });
}

async function safeWrite(write: ActivityWriter, type: ActivityType, data: Record<string, unknown>): Promise<void> {
  try {
    await write(type, data);
  } catch (error) {
    console.error(`sand: an activity row (${type}) was not written:`, error instanceof Error ? error.message : String(error));
  }
}

/** The last non-empty line of a text, for a short message. */
export function lastLineOf(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
}
