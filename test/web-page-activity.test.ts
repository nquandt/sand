/**
 * A page out of use (docs/web.md, "A page out of use"): hidden, or visible with no input for 15 minutes. Its polls
 * stop and its streams close, thus the control plane can scale to zero; in use again, they load and connect at once.
 */
import { describe, expect, test } from "bun:test";
import { HttpApi } from "@sand/client-core/http.ts";
import { IDLE_MS, PageActivity, startPoll, type ActivityGate, type PageEnvironment } from "@sand/client-core/page-activity.ts";

/** A page with a clock and timers that the test moves. */
class FakePage implements PageEnvironment {
  isHidden = false;
  clock = 0;
  private listeners = new Map<string, Set<() => void>>();
  private timers = new Map<number, { at: number; run: () => void }>();
  private nextTimer = 1;

  hidden() { return this.isHidden; }
  on(type: string, listener: () => void) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(listener);
    return () => void set.delete(listener);
  }
  now() { return this.clock; }
  setTimer(run: () => void, ms: number) {
    const id = this.nextTimer++;
    this.timers.set(id, { at: this.clock + ms, run });
    return id;
  }
  clearTimer(timer: unknown) { this.timers.delete(timer as number); }

  emit(type: string) { for (const l of this.listeners.get(type) ?? []) l(); }
  setHidden(hidden: boolean) { this.isHidden = hidden; this.emit("visibility"); }
  advance(ms: number) {
    const end = this.clock + ms;
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.clock = due[1].at;
      due[1].run();
    }
    this.clock = end;
  }
}

/** A gate that the test opens and closes. */
function manualGate(open = true): ActivityGate & { set(open: boolean): void } {
  const listeners = new Set<() => void>();
  return {
    active: () => open,
    subscribe: (l) => { listeners.add(l); return () => void listeners.delete(l); },
    set(next) { if (next === open) return; open = next; for (const l of [...listeners]) l(); },
  };
}

async function until(check: () => boolean, what: string, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(2);
  }
}

describe("PageActivity", () => {
  test("hidden is out of use; shown again is in use", () => {
    const page = new FakePage();
    const gate = new PageActivity(page);
    const changes: boolean[] = [];
    gate.subscribe(() => changes.push(gate.active()));
    expect(gate.active()).toBe(true);
    page.setHidden(true);
    expect(gate.active()).toBe(false);
    page.setHidden(false);
    expect(gate.active()).toBe(true);
    expect(changes).toEqual([false, true]);
  });

  test("a visible page with no input for 15 minutes is out of use; an input brings it back", () => {
    const page = new FakePage();
    const gate = new PageActivity(page);
    page.advance(IDLE_MS - 60_000);
    page.emit("keydown");
    page.advance(IDLE_MS - 1000);
    expect(gate.active()).toBe(true);
    page.advance(1000);
    expect(gate.active()).toBe(false);
    page.emit("pointermove");
    expect(gate.active()).toBe(true);
    page.advance(IDLE_MS);
    expect(gate.active()).toBe(false);
  });

  test("a page hidden while idle is in use again when it is shown", () => {
    const page = new FakePage();
    const gate = new PageActivity(page);
    page.advance(IDLE_MS);
    page.setHidden(true);
    expect(gate.active()).toBe(false);
    page.setHidden(false);
    expect(gate.active()).toBe(true);
  });
});

describe("startPoll", () => {
  test("polls only while the gate is open, and loads at once when it opens", async () => {
    const gate = manualGate(true);
    let runs = 0;
    const stop = startPoll(gate, async () => { runs++; }, () => 20);
    await until(() => runs >= 2, "two polls while open");
    gate.set(false);
    const closedAt = runs;
    await Bun.sleep(80);
    expect(runs).toBe(closedAt);
    gate.set(true);
    // At once: well before the 20 ms of the poll.
    await until(() => runs === closedAt + 1, "a load at once when open again", 15);
    stop();
    const stoppedAt = runs;
    await Bun.sleep(60);
    expect(runs).toBe(stoppedAt);
  });

  test("a closed gate at the start waits for the first load", async () => {
    const gate = manualGate(false);
    let runs = 0;
    const stop = startPoll(gate, async () => { runs++; }, () => 1000);
    await Bun.sleep(30);
    expect(runs).toBe(0);
    gate.set(true);
    await until(() => runs === 1, "the first load");
    stop();
  });
});

describe("HttpApi streams follow the gate", () => {
  test("out of use closes the session stream; in use again connects at once with Last-Event-ID", async () => {
    const gate = manualGate(true);
    const connects: (string | null)[] = [];
    let open = 0;
    const encoder = new TextEncoder();
    const api = new HttpApi({
      baseUrl: "http://sand.test",
      token: async () => "t",
      retryMs: [5000],
      activity: gate,
      fetch: async (request) => {
        connects.push(request.headers.get("last-event-id"));
        const signal = request.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            open++;
            controller.enqueue(encoder.encode(`id: ${7 + connects.length}\nevent: status\ndata: {"status":"idle","attention":"none","statusVersion":1}\n\n`));
            signal.addEventListener("abort", () => { open--; try { controller.error(new DOMException("aborted", "AbortError")); } catch { /* closed */ } });
          },
          cancel() { open--; },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const stop = api.subscribe("s1", 7, () => {});
    await until(() => connects.length === 1 && open === 1, "the first connect");
    expect(connects[0]).toBe("7");

    gate.set(false);
    await until(() => open === 0, "the stream closes when the page is out of use");
    await Bun.sleep(30);
    expect(connects.length).toBe(1);

    gate.set(true);
    // At once, not after the retry wait of 5 s.
    await until(() => connects.length === 2 && open === 1, "a new connect when the page is in use", 500);
    expect(connects[1]).toBe("7");
    stop();
    await until(() => open === 0, "the stream closes on stop");
  });
});
