// Is the page in use? A page that is hidden, or visible with no input for IDLE_MS, sends no polls and keeps no
// stream open, thus the control plane can scale to zero while a forgotten tab or app window stays open. When the
// page is in use again, the polls load at once and the streams connect again (docs/web.md, "A page out of use").
// No DOM here: the browser binding is in @sand/ui-session (lib/page-activity.ts); the tests give a fake environment.

/** The state that the polls and the streams follow. `subscribe` calls back when `active()` changes. */
export interface ActivityGate {
  active(): boolean;
  subscribe(listener: () => void): () => void;
}

/** A gate that is always open: the CLI, the tests, and a host app that does not give one. */
export const ALWAYS_ACTIVE: ActivityGate = { active: () => true, subscribe: () => () => {} };

/** A page that is visible but has no input for this long counts as out of use. */
export const IDLE_MS = 15 * 60_000;

/** The input events that count as use of the page. */
export const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus"] as const;

export interface PageEnvironment {
  hidden(): boolean;
  /** Listen to `visibilitychange` (type "visibility") or to an input event. Returns the function that stops. */
  on(type: "visibility" | (typeof INPUT_EVENTS)[number], listener: () => void): () => void;
  now(): number;
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

/** The gate of a page: visible, and an input in the last `idleMs`. */
export class PageActivity implements ActivityGate {
  private readonly listeners = new Set<() => void>();
  private lastInput: number;
  private idle = false;
  private timer: unknown;
  private state: boolean;

  constructor(private readonly env: PageEnvironment, private readonly idleMs = IDLE_MS) {
    this.lastInput = env.now();
    this.state = !env.hidden();
    env.on("visibility", () => {
      // Shown again: that is a use of the page.
      if (!env.hidden()) this.input();
      else this.update();
    });
    for (const type of INPUT_EVENTS) env.on(type, () => this.input());
    this.arm(idleMs);
  }

  active(): boolean {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private input(): void {
    this.lastInput = this.env.now();
    if (this.idle) {
      this.idle = false;
      this.arm(this.idleMs);
    }
    this.update();
  }

  /** One timer for the idle check. An input only moves `lastInput`; the timer looks at it when it fires. */
  private arm(ms: number): void {
    if (this.timer !== undefined) this.env.clearTimer(this.timer);
    this.timer = this.env.setTimer(() => {
      this.timer = undefined;
      const left = this.lastInput + this.idleMs - this.env.now();
      if (left > 0) return this.arm(left);
      this.idle = true;
      this.update();
    }, ms);
  }

  private update(): void {
    const next = !this.env.hidden() && !this.idle;
    if (next === this.state) return;
    this.state = next;
    for (const listener of [...this.listeners]) listener();
  }
}

/** Resolves when the gate is open (at once if it is), or when the signal aborts. */
export function whenActive(gate: ActivityGate, signal?: AbortSignal): Promise<void> {
  if (gate.active() || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      if (!gate.active() && !signal?.aborted) return;
      off();
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const off = gate.subscribe(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** The timers of `startPoll`: the timers of the runtime. A test gives its own clock. */
const RUNTIME_TIMERS: Pick<PageEnvironment, "setTimer" | "clearTimer"> = {
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * A poll that follows the gate: `run` now, then again `delayMs()` after each end, only while the gate is open.
 * When the gate closes, the timer stops; when it opens, `run` goes at once. Returns the function that stops the poll.
 */
export function startPoll(
  gate: ActivityGate,
  run: () => Promise<unknown>,
  delayMs: () => number,
  timers: Pick<PageEnvironment, "setTimer" | "clearTimer"> = RUNTIME_TIMERS,
): () => void {
  let stopped = false;
  let running = false;
  let timer: unknown;
  const clear = () => {
    if (timer !== undefined) timers.clearTimer(timer);
    timer = undefined;
  };
  const tick = async () => {
    clear();
    if (stopped || running || !gate.active()) return;
    running = true;
    try {
      await run();
    } catch {
      // `run` shows its own error. The next tick tries again.
    } finally {
      running = false;
    }
    if (!stopped && gate.active()) timer = timers.setTimer(() => void tick(), delayMs());
  };
  const off = gate.subscribe(() => {
    if (gate.active()) void tick();
    else clear();
  });
  void tick();
  return () => {
    stopped = true;
    clear();
    off();
  };
}
