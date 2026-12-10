// Measures the bytes that the browser loads when the user opens the first edit tool call (the diff view).
// Run after the build: node bench/diffbytes.ts
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium } from "playwright";

const root = join(import.meta.dirname, "..");
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".jsonl": "application/x-ndjson", ".txt": "text/plain" };
const views: Record<string, string> = { react: "react/dist", "react-lite": "react/dist-lite", solid: "solid/dist" };
const browser = await chromium.launch({ channel: "chromium", headless: true });
let port = 4501;
for (const [name, dir] of Object.entries(views)) {
  const dist = join(root, dir);
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    let file = url.pathname.startsWith("/data/") ? join(root, url.pathname) : join(dist, normalize(url.pathname));
    if (!existsSync(file) || url.pathname === "/") file = join(dist, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(await readFile(file));
  });
  await new Promise<void>((r) => srv.listen(port, "127.0.0.1", () => r()));
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`http://127.0.0.1:${port++}/?mode=tail`);
  await page.evaluate(() => (window as any).__bench.ready);
  const loaded: { url: string; raw: number; gz: number }[] = [];
  page.on("response", async (r) => {
    if (!r.url().endsWith(".js") && !r.url().endsWith(".css") && !r.url().endsWith(".wasm")) return;
    const b = await r.body().catch(() => Buffer.alloc(0));
    loaded.push({ url: r.url().split("/").pop()!, raw: b.length, gz: gzipSync(b, { level: 9 }).length });
  });
  // Find a closed edit tool call; scroll up until one is in the DOM.
  const found = await page.evaluate(async () => {
    const sc = document.querySelector<HTMLElement>("[data-scroller]") ?? document.scrollingElement as HTMLElement;
    const scroller = (window as any).__bench?.scrollerEl ?? [...document.querySelectorAll<HTMLElement>("*")].find((e) => e.scrollHeight > e.clientHeight + 100 && getComputedStyle(e).overflowY !== "visible") ?? sc;
    for (let i = 0; i < 200; i++) {
      const btn = [...scroller.querySelectorAll<HTMLElement>('[data-tool-toggle][aria-expanded="false"]')].find((b) => b.querySelector("b")?.textContent === "edit");
      if (btn) { btn.click(); return true; }
      scroller.scrollTop -= 600;
      await new Promise((r) => requestAnimationFrame(() => r(0)));
    }
    return false;
  });
  // Wait for the highlighted diff (a shadow root or a pre with spans) and for the network to be quiet.
  await page.waitForTimeout(500);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);
  const sum = loaded.reduce((a, x) => ({ raw: a.raw + x.raw, gz: a.gz + x.gz }), { raw: 0, gz: 0 });
  console.log(`| ${name} | ${found ? "yes" : "NO"} | ${loaded.length} | ${(sum.raw / 1024).toFixed(1)} | ${(sum.gz / 1024).toFixed(1)} |`);
  console.log("   files:", loaded.map((x) => `${x.url} ${(x.gz / 1024).toFixed(0)}K`).join(", "));
  await page.close();
  srv.close();
}
await browser.close();
