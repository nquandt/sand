// Makes the result tables (one for each profile; the median of the runs) from results/raw-<tag>.json.
// Run: node bench/report.ts [tag]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const tag = process.argv[2] ?? "final";
const all = JSON.parse(readFileSync(join(root, "results", `raw-${tag}.json`), "utf8"));
const median = (xs: number[]) => { const s = xs.slice().sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const views = ["react", "react-lite", "solid"].filter((v) => Object.keys(all.results).some((k) => k.startsWith(v + "/")));

// [label, getter, target (only for the phone profiles where noted), lower is better]
type Metric = [string, (r: any) => number, ((profile: string) => number | undefined)?];
const metrics: Metric[] = [
  ["First render at the bottom, cold (ms)", (r) => r.tail.navToRenderMs, (p) => (p === "4x" ? 1000 : p === "6x" ? 1500 : 500)],
  ["First render at the bottom, warm (ms)", (r) => r.tailWarm.navToRenderMs],
  ["Load 5,000 items + render (ms)", (r) => r.full.loadToRenderMs, (p) => (p === "4x" ? 1500 : p === "6x" ? 2000 : 500)],
  ["- of it: fetch + parse 13 MB + reduce (ms)", (r) => r.full.fetchMs + r.full.applyMs],
  ["- of it: render to the bottom (ms)", (r) => r.full.renderMs],
  ["JS heap after load, after GC (MB)", (r) => r.heapUsedMB, () => 50],
  ["Drafts: long tasks (count)", (r) => r.live.drafts.count],
  ["Drafts: worst long task (ms)", (r) => r.live.drafts.max, () => 100],
  ["Drafts: worst frame (ms)", (r) => r.live.drafts.frames.max, (p) => (p === "desktop" ? 50 : 100)],
  ["Drafts: frames over 50 ms (count)", (r) => r.live.drafts.frames.over50],
  ["Tool calls (100 events): worst long task (ms)", (r) => r.live.tools.max, () => 100],
  ["Tool calls: worst frame (ms)", (r) => r.live.tools.frames.max],
  ["Scroll: frame p50 (ms)", (r) => r.scroll.p50],
  ["Scroll: frame p95 (ms)", (r) => r.scroll.p95, (p) => (p === "desktop" ? 17 : 33)],
  ["Scroll: frame p99 (ms)", (r) => r.scroll.p99, (p) => (p === "desktop" ? 33 : 50)],
  ["Scroll: frames over 50 ms (count)", (r) => r.scroll.over50],
  ["Scroll: frames over 50 ms (% of frames)", (r) => (100 * r.scroll.over50) / r.scroll.frames, (p) => (p === "desktop" ? 1 : 5)],
  ["Scroll: steps of 800 px to the top (count)", (r) => r.scroll.steps],
];
const fmt = (x: number) => (Math.abs(x) < 10 ? x.toFixed(1) : x.toFixed(0));
let md = `Chromium ${all.chromium}, ${all.runs} runs, median. Measured ${all.when}.\n`;
for (const profile of ["desktop", "4x", "6x"]) {
  if (!views.some((v) => all.results[`${v}/${profile}`])) continue;
  md += `\n### ${profile === "desktop" ? "Desktop (1280x900, no throttle)" : `Phone emulation (390x844, DPR 3, touch, CPU throttle ${profile})`}\n\n`;
  md += `| Measurement | Target | ${views.join(" | ")} |\n| --- | --- |${" --- |".repeat(views.length)}\n`;
  for (const [label, get, target] of metrics) {
    const t = target?.(profile);
    const cells = views.map((v) => {
      const runs = all.results[`${v}/${profile}`];
      if (!runs) return "-";
      const m = median(runs.map(get));
      return fmt(m) + (t === undefined ? "" : m <= t ? "" : " (over)");
    });
    md += `| ${label} | ${t === undefined ? "-" : "≤ " + t} | ${cells.join(" | ")} |\n`;
  }
  const checks = views.map((v) => {
    const runs = all.results[`${v}/${profile}`] ?? [];
    const ok = runs.every((r: any) => r.live.textCorrect && r.live.domHasEnd && r.live.atBottomEnd && r.live.domCodeBlocks === r.live.codeBlocks);
    return `${ok ? "yes" : "NO"} (${runs.length}/${runs.length})`.replace(/\((\d+)\/\d+\)/, ok ? "($1 of $1)" : "");
  });
  md += `| Live text correct, all code blocks, view at the bottom | yes | ${checks.join(" | ")} |\n`;
  md += `| Scroll reached the top | yes | ${views.map((v) => ((all.results[`${v}/${profile}`] ?? []).every((r: any) => r.scroll.reachedTop) ? "yes" : "NO")).join(" | ")} |\n`;
  md += `| Page errors | 0 | ${views.map((v) => (all.results[`${v}/${profile}`] ?? []).reduce((a: number, r: any) => a + r.errors.length, 0)).join(" | ")} |\n`;
}
console.log(md);
writeFileSync(join(root, "results", `tables-${tag}.md`), md);
