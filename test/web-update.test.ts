import { expect, test } from "bun:test";
import { mainScript, mainScriptHash, newBuild } from "../packages/ui-session/src/lib/web-update.ts";

const page = (hash: string) => `<!doctype html><html><head><script>var t = 1;</script>
<script type="module" crossorigin src="/app/assets/index-${hash}.js"></script>
<link rel="stylesheet" crossorigin href="/app/assets/index-x.css"></head><body><div id="root"></div></body></html>`;

test("mainScript finds the main script of a built page, and not the dev script", () => {
  expect(mainScript(page("gELsU36Q"))).toBe("/app/assets/index-gELsU36Q.js");
  expect(mainScript(`<script type="module" src="/src/main.tsx"></script>`)).toBeNull();
});

test("newBuild is true only for a different build", async () => {
  const loaded = "/app/assets/index-old.js";
  expect(await newBuild(loaded, async () => page("old"))).toBe(false);
  expect(await newBuild(loaded, async () => page("new"))).toBe(true);
  // No check is possible: no bar.
  expect(await newBuild(null, async () => page("new"))).toBe(false);
  expect(await newBuild(loaded, async () => "<html>maintenance</html>")).toBe(false);
  expect(await newBuild(loaded, async () => { throw new Error("offline"); })).toBe(false);
});

test("mainScriptHash reports a short production hash and no development hash", () => {
  expect(mainScriptHash("/app/assets/index-gELsU36Q.js")).toBe("gELsU36Q");
  expect(mainScriptHash("/src/main.tsx")).toBeNull();
});
