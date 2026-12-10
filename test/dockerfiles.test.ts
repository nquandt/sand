// Each Dockerfile stage that runs `bun install --frozen-lockfile` must copy the root package.json, bun.lock and the
// package.json of every workspace first: with one lockfile for the repository, a missing workspace fails the frozen
// install (docs/monorepo.md, "Image builds"). This test fails when a new workspace is not added to those stages.
import { Glob } from "bun";
import { expect, test } from "bun:test";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
const DOCKERFILES = ["images/control/Dockerfile", "images/base/Dockerfile"];

async function workspaces(): Promise<string[]> {
  const root = (await Bun.file(join(repo, "package.json")).json()) as { workspaces: string[] };
  const found: string[] = [];
  for (const pattern of root.workspaces) {
    for await (const file of new Glob(`${pattern}/package.json`).scan({ cwd: repo })) found.push(file.replaceAll("\\", "/"));
  }
  return found.sort();
}

/** The stages of a Dockerfile: the text from each FROM to the next. Continued lines are joined. */
function stages(text: string): { name: string; lines: string[] }[] {
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((line) => line.trim());
  const out: { name: string; lines: string[] }[] = [];
  for (const line of lines) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) out.push({ name: from[2] ?? `final (${from[1]})`, lines: [] });
    else out.at(-1)?.lines.push(line);
  }
  return out;
}

/** The sources of the COPY lines (not COPY --from) before the first frozen install of the stage. */
function copiedBeforeInstall(lines: string[]): Set<string> | null {
  const install = lines.findIndex((line) => /^RUN\b.*\bbun install\b.*--frozen-lockfile/.test(line));
  if (install < 0) return null;
  const copied = new Set<string>();
  for (const line of lines.slice(0, install)) {
    const copy = /^COPY\s+(.*)$/i.exec(line);
    if (!copy || /--from=/.test(copy[1]!)) continue;
    const parts = copy[1]!.split(/\s+/).filter((part) => !part.startsWith("--"));
    for (const source of parts.slice(0, -1)) copied.add(source.replace(/^\.\//, ""));
  }
  return copied;
}

test("the repository has the expected workspaces (the scan works)", async () => {
  const found = await workspaces();
  expect(found).toContain("apps/sand-web/package.json");
  expect(found).toContain("packages/handoff/package.json");
  expect(found.length).toBeGreaterThanOrEqual(7);
});

test("each frozen bun install copies the root files and every workspace package.json first", async () => {
  const needed = ["package.json", "bun.lock", ...(await workspaces())];
  const missing: string[] = [];
  let checked = 0;
  for (const dockerfile of DOCKERFILES) {
    for (const stage of stages(await Bun.file(join(repo, dockerfile)).text())) {
      const copied = copiedBeforeInstall(stage.lines);
      if (!copied) continue;
      checked++;
      for (const file of needed) if (!copied.has(file)) missing.push(`${dockerfile} (stage ${stage.name}): ${file}`);
    }
  }
  // images/control: web and final; images/base: bridge.
  expect(checked).toBe(3);
  expect(missing).toEqual([]);
});

test("the parser finds a missing workspace", () => {
  const text = "FROM oven/bun AS web\nCOPY package.json bun.lock ./\nCOPY packages/a/package.json ./packages/a/package.json\nRUN bun install --frozen-lockfile\n";
  const copied = copiedBeforeInstall(stages(text)[0]!.lines)!;
  expect([...copied].sort()).toEqual(["bun.lock", "package.json", "packages/a/package.json"]);
  expect(copied.has("packages/b/package.json")).toBe(false);
});
