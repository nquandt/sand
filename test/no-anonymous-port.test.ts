import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Requirement ID-7 (docs/requirements.md): no anonymous public port. The code must not
 * open a sandbox port (the Azure call "ports/add" or "ports" update) and must not ask
 * for anonymous port access. A future port feature uses Entra ingress auth and
 * changes this test on purpose.
 */
import { SAND_SOURCES } from "./sources";

const root = join(import.meta.dir, "..");

function sources(folder: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(folder)) {
    if (name === "node_modules" || name === "dist") continue;
    const path = join(folder, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.(ts|tsx|js|mjs)$/.test(name)) out.push(path);
  }
  return out;
}

test("no source opens a sandbox port or asks for anonymous access", () => {
  const files = SAND_SOURCES.flatMap((folder) => sources(join(root, folder)));
  expect(files.length).toBeGreaterThan(0);
  const bad: string[] = [];
  for (const file of files) {
    // "/sand/ports" is the route of the Docker broker in the sandbox network (docs/docker-design.md), not a port of a
    // sandbox.
    const text = readFileSync(file, "utf8").replaceAll("/sand/ports", "");
    if (/\/ports\/(add|update)|\bports\/?["'`]|anonymous\s*:\s*true/.test(text)) bad.push(relative(root, file));
  }
  expect(bad).toEqual([]);
});
