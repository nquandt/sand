// The page side of the benchmark. It has no framework code; both views call `bootBench`.
// bench/run.ts (Playwright) calls the functions on `window.__bench`.
import { fetchEvents, type TranscriptStore } from "./store.ts";
import type { StreamEvent } from "./types.ts";

const longTasks: { start: number; duration: number }[] = [];
try {
  new PerformanceObserver((l) => { for (const e of l.getEntries()) longTasks.push({ start: e.startTime, duration: e.duration }); })
    .observe({ type: "longtask", buffered: true });
} catch { /* no longtask support */ }

const raf = () => new Promise<number>((r) => requestAnimationFrame(r));

/** Waits until the element of the item is in the DOM and inside the visible part of the scroller. */
async function waitVisible(scroller: HTMLElement, id: string, timeoutMs = 60000) {
  const t0 = performance.now();
  for (;;) {
    const el = scroller.querySelector(`[data-id="${id}"]`);
    if (el) {
      const a = el.getBoundingClientRect(), b = scroller.getBoundingClientRect();
      if (a.bottom > b.top && a.top < b.bottom) return true;
    }
    if (performance.now() - t0 > timeoutMs) return false;
    await raf();
  }
}

function frameStats(deltas: number[]) {
  const s = deltas.slice().sort((a, b) => a - b);
  const q = (p: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))]! : 0);
  return { frames: s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1] ?? 0, over50: s.filter((d) => d > 50).length };
}
function tasksIn(t0: number, t1: number) {
  const xs = longTasks.filter((t) => t.start >= t0 && t.start <= t1);
  return { count: xs.length, max: Math.max(0, ...xs.map((t) => t.duration)), over100: xs.filter((t) => t.duration > 100).length, total: xs.reduce((a, t) => a + t.duration, 0) };
}

export function bootBench(store: TranscriptStore, getScroller: () => HTMLElement, isFollowing: () => boolean) {
  const mode = new URLSearchParams(location.search).get("mode") ?? "full";
  const result: Record<string, unknown> = { mode };
  let liveEvents: StreamEvent[] = [];

  const ready = (async () => {
    const t0 = performance.now();
    const events = await fetchEvents(mode === "tail" ? "/data/tail.jsonl" : "/data/session.jsonl");
    const tFetched = performance.now();
    store.applyMany(events);
    const tApplied = performance.now();
    const lastId = store.ids[store.ids.length - 1]!;
    result.visible = await waitVisible(getScroller(), lastId);
    // Two more frames: the list measures its rows and the view settles at the bottom.
    await raf(); await raf();
    await waitVisible(getScroller(), store.ids[store.ids.length - 1]!);
    const tRendered = performance.now();
    performance.mark("bottom-rendered");
    const sc = getScroller();
    Object.assign(result, {
      items: store.items.size, topLevel: store.ids.length,
      fetchMs: tFetched - t0, applyMs: tApplied - tFetched, renderMs: tRendered - tApplied, loadToRenderMs: tRendered - t0,
      navToRenderMs: tRendered, // performance.now() starts at navigation
      atBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight < 4,
      domRows: sc.querySelectorAll("[data-id]").length,
    });
    liveEvents = await fetchEvents("/data/live.jsonl");
    return result;
  })();

  async function live(fps = 20) {
    const finalText = await (await fetch("/data/live-final.txt")).text();
    const sc = getScroller();
    const deltas: number[] = [];
    let stop = false, last = performance.now(), followLost = 0;
    const loop = (t: number) => { deltas.push(t - last); last = t; if (!isFollowing()) followLost++; if (!stop) requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    const tools = liveEvents.filter((e) => e.type === "item.upsert" && e.item.kind === "tool_call");
    const drafts = liveEvents.filter((e) => !(e.type === "item.upsert" && e.item.kind === "tool_call"));
    const play = (evs: StreamEvent[]) => new Promise<{ t0: number; t1: number; lateMs: number }>((res) => {
      let i = 0; const t0 = performance.now(); let lateMs = 0;
      const tick = () => {
        const due = t0 + (i * 1000) / fps;
        lateMs = Math.max(lateMs, performance.now() - due);
        store.apply(evs[i]!);
        i++;
        if (i < evs.length) setTimeout(tick, Math.max(0, t0 + (i * 1000) / fps - performance.now()));
        else res({ t0, t1: performance.now(), lateMs });
      };
      tick();
    });
    const a = await play(tools);
    const toolFrames = deltas.splice(0);
    const b = await play(drafts);
    await raf(); await raf(); await raf();
    stop = true;
    const draftFrames = deltas.splice(0);
    const id = (drafts[drafts.length - 1] as Extract<StreamEvent, { type: "item.upsert" }>).item.id;
    const el = sc.querySelector(`[data-id="${id}"]`);
    const dom = el?.textContent ?? "";
    const codeBlocks = (finalText.match(/^```/gm)?.length ?? 0) / 2;
    return {
      tools: { ...tasksIn(a.t0, a.t1), frames: frameStats(toolFrames), lateMs: a.lateMs },
      drafts: { ...tasksIn(b.t0, b.t1), frames: frameStats(draftFrames), lateMs: b.lateMs },
      textCorrect: store.text(id) === finalText && !store.isDraft(id),
      domHasEnd: dom.includes("END-OF-LIVE-MESSAGE"),
      domCodeBlocks: el?.querySelectorAll("pre").length ?? 0, codeBlocks,
      atBottomEnd: sc.scrollHeight - sc.scrollTop - sc.clientHeight < 4,
      lastVisible: await waitVisible(sc, id, 2000),
      framesNotFollowing: followLost,
    };
  }

  async function scroll(step = 800, maxSteps = 1500) {
    const sc = getScroller();
    const deltas: number[] = [];
    const t0 = performance.now();
    let last = await raf(), steps = 0;
    while (sc.scrollTop > 0 && steps < maxSteps) {
      sc.scrollTop = Math.max(0, sc.scrollTop - step);
      const t = await raf();
      deltas.push(t - last); last = t; steps++;
    }
    const t1 = performance.now();
    return { ...frameStats(deltas), steps, reachedTop: sc.scrollTop === 0, durationMs: t1 - t0, longTasks: tasksIn(t0, t1),
      firstVisible: await waitVisible(sc, store.ids[0]!, 3000) };
  }

  /** Opens the first collapsed tool call in view with a click and waits for the body. */
  async function openTool() {
    const sc = getScroller();
    const btn = sc.querySelector<HTMLElement>('[data-tool-toggle][aria-expanded="false"]');
    if (!btn) return { ok: false };
    const t0 = performance.now();
    btn.click();
    for (let i = 0; i < 600; i++) {
      await raf();
      if (btn.closest("[data-id]")?.querySelector("[data-tool-body]")) return { ok: true, ms: performance.now() - t0 };
    }
    return { ok: false };
  }

  (window as any).__bench = { ready, live, scroll, openTool, store };
}
