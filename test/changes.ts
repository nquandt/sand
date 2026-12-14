/**
 * Waits of the tests without a clock. A flaky test is a bug: a test does not sleep to let something happen, has no
 * deadline of its own and does not retry. It waits on a signal of the code under test or of a fake.
 *
 * The code under test, a fake or a watcher calls `bump()` at each change. `when(check)` checks its condition now and
 * again after each bump, never on a timer. A change that never comes ends at the timeout of the test runner, which
 * names the test.
 */
import type { Hub } from "../src/control/sessions/hub.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";

export class Changes {
  private count = 0;
  private wakers: (() => void)[] = [];

  /** A change happened: wake the waits, which check their condition again. */
  readonly bump = (): void => {
    this.count++;
    for (const wake of this.wakers.splice(0)) wake();
  };

  /** Resolves when `check` is true. `check` runs now and after each change; a change during a check runs it again. */
  async when(check: () => boolean | Promise<boolean>): Promise<void> {
    for (;;) {
      const seen = this.count;
      if (await check()) return;
      if (this.count === seen) await held(new Promise<void>((wake) => this.wakers.push(wake)));
    }
  }
}

/**
 * Keep the process alive while a wait is pending. The code under test may use timers that do not hold the process
 * (`unref`); a wait on a promise alone would then stop the event loop with the change still to come. The timer never
 * fires: it is no deadline.
 */
export async function held<T>(wait: Promise<T>): Promise<T> {
  const alive = setInterval(() => {}, 2 ** 30);
  try {
    return await wait;
  } finally {
    clearInterval(alive);
  }
}

/**
 * Bump `changes` after each transaction of the session store, committed or rolled back. All the writes of the
 * store go through `db.tx` (src/control/sessions/db.ts), thus a condition on the store is checked after each write.
 * Returns a function that stops the watch.
 */
export function watchStore(store: SessionStore, changes: Changes): () => void {
  const db = store.db;
  const tx = db.tx;
  db.tx = async function (this: unknown, work) {
    try {
      return await tx.call(db, work);
    } finally {
      changes.bump();
    }
  } as typeof db.tx;
  return () => {
    db.tx = tx;
  };
}

/**
 * Bump `changes` after each change of the hub of a session API: a bridge stream attached or ended, and each signal
 * to the session and list streams.
 */
export function watchHub(hub: Hub, changes: Changes): void {
  const attach = hub.attachBridge.bind(hub);
  hub.attachBridge = (sessionId, channel) => {
    const detach = attach(sessionId, channel);
    changes.bump();
    return () => {
      detach();
      changes.bump();
    };
  };
  const close = hub.closeBridge.bind(hub);
  hub.closeBridge = (sessionId) => {
    close(sessionId);
    changes.bump();
  };
  const emitSession = hub.emitSession.bind(hub);
  hub.emitSession = (sessionId, signal) => {
    emitSession(sessionId, signal);
    changes.bump();
  };
  const emitList = hub.emitList.bind(hub);
  hub.emitList = (userId, signal) => {
    emitList(userId, signal);
    changes.bump();
  };
}

/** Bump `changes` after each call of the named methods of `target` (after an async method settles). */
export function watchCalls<T extends object>(target: T, methods: (keyof T & string)[], changes: Changes): void {
  for (const name of methods) {
    const method = target[name] as unknown as (...args: unknown[]) => unknown;
    (target as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
      let result: unknown;
      try {
        result = method.apply(target, args);
      } catch (error) {
        changes.bump();
        throw error;
      }
      if (result instanceof Promise) return result.finally(changes.bump);
      changes.bump();
      return result;
    };
  }
}
