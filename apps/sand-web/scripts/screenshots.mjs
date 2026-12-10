// Takes screenshots of each page with Playwright (Chromium), at phone and desktop sizes, in light and dark.
// Run the dev server first (bun run dev), then: node scripts/screenshots.mjs [outDir] [filter]
// The default outDir is design/screenshots. The filter is a part of a scenario name.
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.BASE_URL ?? "http://localhost:5180";
const OUT = process.argv[2] ?? "design/screenshots";
const FILTER = process.argv[3] ?? "";
const ALL = process.env.ALL === "1";
mkdirSync(OUT, { recursive: true });

const VIEWPORTS = { phone: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } };
const THEMES = ["light", "dark"];

const openTools = async (page, n) => {
  const toggles = page.locator('[data-testid="transcript"] [data-tool-toggle][aria-expanded="false"]:not([disabled])');
  for (let i = 0; i < n; i++) {
    const t = toggles.first();
    if (!(await t.count())) break;
    await t.click();
    await page.waitForTimeout(150);
  }
};

/** Each scenario: a path, an optional action, and which sizes and themes to keep (all of them with ALL=1). */
const SCENARIOS = [
  { name: "sessions", path: "/", keep: "all" },
  { name: "sessions-search", path: "/?q=heartbeat", wait: 800, keep: ["phone-light", "desktop-dark"] },
  { name: "sessions-ended", path: "/", keep: ["phone-dark"], act: async (p) => { await p.getByRole("button", { name: /Ended/ }).first().click(); await p.locator('section[aria-label="Ended"]').scrollIntoViewIfNeeded(); } },
  { name: "session-approval", path: "/s/s1", keep: "all" },
  { name: "session-question", path: "/s/s2", keep: ["phone-light", "desktop-dark"] },
  { name: "session-tools-open", path: "/s/s1", keep: ["phone-dark", "desktop-light"], act: async (p) => {
    // Close the request area, then open a shell output, the subagent, and a diff.
    const tr = p.locator('[data-testid="transcript"]');
    await tr.evaluate((el) => { el.scrollTop = 0; });
    await p.waitForTimeout(200);
    for (const label of ["ls -la", "Subagent", "src/control/stream.ts"]) {
      const b = tr.locator("[data-tool-toggle]:not([disabled])", { hasText: label }).first();
      if (await b.count()) { await b.click(); await p.waitForTimeout(300); }
    }
    await p.waitForTimeout(1500);
    const diff = tr.locator("[data-tool-toggle]:not([disabled])", { hasText: "src/control/stream.ts" }).first();
    if (await diff.count()) await diff.scrollIntoViewIfNeeded();
  } },
  { name: "session-live", path: "/s/s4", wait: 6500, keep: ["phone-light", "phone-dark", "desktop-dark"] },
  { name: "session-ended", path: "/s/s13", keep: ["phone-light", "phone-dark", "desktop-dark"] },
  { name: "session-long", path: "/s/s12", keep: ["desktop-dark"] },
  { name: "new-session", path: "/new", keep: "all" },
  { name: "terminal", path: "/s/s4/terminal", wait: 1200, keep: ["phone-light", "phone-dark", "desktop-dark"] },
  { name: "settings", path: "/settings", keep: "all" },
];

const browser = await chromium.launch();
const errors = [];
for (const sc of SCENARIOS) {
  if (FILTER && !sc.name.includes(FILTER)) continue;
  for (const [vpName, vp] of Object.entries(VIEWPORTS)) {
    for (const theme of THEMES) {
      const tag = `${vpName}-${theme}`;
      if (!ALL && sc.keep !== "all" && !sc.keep.includes(tag)) continue;
      const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 2, colorScheme: theme, hasTouch: vpName === "phone", isMobile: vpName === "phone" });
      await ctx.addInitScript((t) => { try { localStorage.setItem("sand.theme", t); } catch {} }, theme);
      const page = await ctx.newPage();
      page.on("pageerror", (e) => errors.push(`${sc.name} ${tag}: ${e.message}`));
      page.on("console", (m) => { if (m.type() === "error") errors.push(`${sc.name} ${tag}: console: ${m.text()}`); });
      await page.goto(BASE + sc.path, { waitUntil: "networkidle" });
      await page.waitForTimeout(sc.wait ?? 700);
      if (sc.act) await sc.act(page);
      await page.waitForTimeout(400);
      const file = join(OUT, `${sc.name}-${tag}.png`);
      await page.screenshot({ path: file });
      console.log("saved", file);
      await ctx.close();
    }
  }
}
await browser.close();
if (errors.length) { console.log("ERRORS:\n" + errors.join("\n")); process.exitCode = 1; }
