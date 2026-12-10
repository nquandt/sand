import { Glob } from "bun";
import { expect, test } from "bun:test";
import { dirname, join, relative, resolve } from "node:path";
import { PACKAGE_SOURCES } from "./sources.ts";

const repo = join(import.meta.dir, "..");
const specifier = /(?:from\s+|import\s*\(?\s*|require\s*\(\s*|export\s+\*\s+from\s+)["']([^"']+)["']/g;

/** Each import specifier of each source file under `dir` (relative to the repository root). */
async function imports(dir: string): Promise<{ file: string; spec: string }[]> {
  const root = join(repo, dir);
  const out: { file: string; spec: string }[] = [];
  for await (const file of new Glob("**/*.{ts,tsx}").scan(root)) {
    if (file.split(/[\/]/).includes("node_modules")) continue;
    const text = await Bun.file(join(root, file)).text();
    for (const m of text.matchAll(specifier)) out.push({ file: join(dir, file), spec: m[1]! });
  }
  return out;
}

/** The path of a relative specifier, from the repository root with "/" separators; undefined for a package name. */
function target(file: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  return relative(repo, resolve(repo, dirname(file), spec)).replaceAll("\\", "/");
}

/** The workspace names of the apps, the services and the root: code outside them must not import them by name. */
const APP_NAMES = /^(sand|sand-web)(\/|$)/;

// Boundary: the direction is apps -> packages, never back. A package must not import an app, a service or the
// control plane.
test("no package imports from apps/, services/ or src/control", async () => {
  const bad: string[] = [];
  for (const dir of PACKAGE_SOURCES) {
    for (const { file, spec } of await imports(dir)) {
      const path = target(file, spec);
      const app = path ? /^(apps|services)\//.test(path) : APP_NAMES.test(spec) || spec.startsWith("@/");
      const control = path ? path.startsWith("src/control") : false;
      if (app || control) bad.push(`${file}: ${spec}`);
    }
  }
  expect(bad).toEqual([]);
});

// Boundary: client-core has no DOM and no framework code. A later terminal client uses it.
test("client-core imports no React, no UI package and no DOM-only module", async () => {
  const forbidden = /^(react|react-dom|scheduler|lucide-react|@tanstack\/react-|@sand\/ui-session|@xterm\/|dompurify|@pierre\/diffs)(\/|$)|\.tsx$/;
  const bad: string[] = [];
  for (const { file, spec } of await imports("packages/client-core/src")) if (forbidden.test(spec)) bad.push(`${file}: ${spec}`);
  expect(bad).toEqual([]);

  // No use of the DOM globals (comments aside). The browser gives its storage, fetch and navigation as options.
  const dom = /\b(document|window|localStorage|sessionStorage|navigator|HTMLElement|ResizeObserver|matchMedia)\b/;
  const root = join(repo, "packages/client-core/src");
  for await (const file of new Glob("**/*.{ts,tsx}").scan(root)) {
    expect(file.endsWith(".tsx")).toBe(false);
    const code = (await Bun.file(join(root, file)).text()).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect({ file, dom: dom.exec(code)?.[0] ?? null }).toEqual({ file, dom: null });
  }
});
