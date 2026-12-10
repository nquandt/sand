// The Playwright benchmark. Run with Node 26 (it runs TypeScript): node bench/run.ts [--fw react,solid] [--profiles desktop,4x,6x] [--runs 5]
// It serves each production build and the data with a small static server, then measures in Chromium.
import { createServer, type Server } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { chromium, type Browser } from "playwright";

const root = join(import.meta.dirname, "..");
const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1]! : d; };
const FWS = arg("fw", "react,react-lite,solid").split(",");
const PROFILES = arg("profiles", "desktop,4x,6x").split(",");
const RUNS = Number(arg("runs", "5"));
const SCROLL_STEP = Number(arg("step", "800"));

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".jsonl": "application/x-ndjson", ".txt": "text/plain", ".wasm": "application/wasm", ".json": "application/json" };
function serve(dist: string, port: number): Promise<Server> {
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    let file = url.pathname.startsWith("/data/") ? join(root, url.pathname) : join(dist, normalize(url.pathname));
    if (!existsSync(file) || url.pathname === "/") file = join(dist, "index.html");
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  return new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv)));
}

async function oneRun(browser: Browser, base: string, profile: string, withOpen: boolean) {
  const phone = profile !== "desktop";
  const ctx = await browser.newContext(phone
    ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true }
    : { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  if (phone) await cdp.send("Emulation.setCPUThrottlingRate", { rate: Number(profile.replace("x", "")) });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.setDefaultTimeout(600_000);

  // Cold: the first navigation in a fresh context (no code cache). Warm: the second navigation.
  await page.goto(base + "/?mode=tail");
  const tail = await page.evaluate(() => (window as any).__bench.ready);
  await page.goto(base + "/?mode=tail");
  const tailWarm = await page.evaluate(() => (window as any).__bench.ready);

  await page.goto(base + "/?mode=full");
  const full = await page.evaluate(() => (window as any).__bench.ready);
  await cdp.send("HeapProfiler.collectGarbage");
  const heap = await cdp.send("Runtime.getHeapUsage");
  const open = withOpen ? await page.evaluate(() => (window as any).__bench.openTool()) : undefined;
  const live = await page.evaluate(() => (window as any).__bench.live(20));
  const scroll = await page.evaluate((s) => (window as any).__bench.scroll(s, 3000), SCROLL_STEP);
  await ctx.close();
  return { tail, tailWarm, full, heapUsedMB: heap.usedSize / 1048576, open, live, scroll, errors };
}

const median = (xs: number[]) => { const s = xs.slice().sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

const browser = await chromium.launch({ channel: "chromium", headless: true });
console.log("Chromium", browser.version());
const all: Record<string, any> = { chromium: browser.version(), when: new Date().toISOString(), runs: RUNS, step: SCROLL_STEP, results: {} };
let port = 4401;
for (const fw of FWS) {
  const srv = await serve(fw === "react-lite" ? join(root, "react", "dist-lite") : join(root, fw, "dist"), port);
  const base = `http://127.0.0.1:${port++}`;
  for (const profile of PROFILES) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      const r = await oneRun(browser, base, profile, i === 0);
      console.log(fw, profile, i, JSON.stringify({ tail: r.tail.navToRenderMs | 0, full: r.full.loadToRenderMs | 0, heap: r.heapUsedMB | 0, drafts: r.live.drafts.max | 0, ok: r.live.textCorrect && r.live.domHasEnd, scrollP95: r.scroll.p95 | 0, top: r.scroll.reachedTop, err: r.errors.length }));
      runs.push(r);
    }
    all.results[`${fw}/${profile}`] = runs;
  }
  srv.close();
}
await browser.close();

// The summary: the median of the runs.
const M = (runs: any[], f: (r: any) => number) => median(runs.map(f));
const rows: string[] = [];
const row = (k: string, runs: any[]) => rows.push(`| ${k} | ` + [
  M(runs, (r) => r.tail.navToRenderMs), M(runs, (r) => r.tailWarm.navToRenderMs), M(runs, (r) => r.full.loadToRenderMs), M(runs, (r) => r.full.fetchMs + r.full.applyMs),
  M(runs, (r) => r.heapUsedMB),
  M(runs, (r) => r.live.drafts.count), M(runs, (r) => r.live.drafts.max), M(runs, (r) => r.live.drafts.frames.max),
  M(runs, (r) => r.live.tools.max), M(runs, (r) => r.live.tools.frames.max),
  M(runs, (r) => r.scroll.p50), M(runs, (r) => r.scroll.p95), M(runs, (r) => r.scroll.p99), M(runs, (r) => r.scroll.over50),
].map((x) => x.toFixed(x < 10 ? 1 : 0)).join(" | ") + ` | ${runs.every((r) => r.live.textCorrect && r.live.domHasEnd && r.live.atBottomEnd) ? "yes" : "NO"} | ${runs.every((r) => r.scroll.reachedTop) ? "yes" : "NO"} |`);
for (const [k, runs] of Object.entries(all.results)) row(k, runs as any[]);
const header = "| view/profile | first bottom render, cold (ms) | first bottom render, warm (ms) | load 5,000 + render (ms) | of it: fetch + reduce (ms) | heap (MB) | draft long tasks (count) | draft worst long task (ms) | draft worst frame (ms) | tool-phase worst long task (ms) | tool-phase worst frame (ms) | scroll p50 | scroll p95 | scroll p99 | scroll frames > 50 ms | live text correct + at bottom | reached top |\n|" + " --- |".repeat(17);
const summary = header + "\n" + rows.join("\n");
console.log(summary);
await mkdir(join(root, "results"), { recursive: true });
const tag = arg("tag", "latest");
await writeFile(join(root, "results", `raw-${tag}.json`), JSON.stringify(all, null, 1));
await writeFile(join(root, "results", `summary-${tag}.md`), summary + "\n");
