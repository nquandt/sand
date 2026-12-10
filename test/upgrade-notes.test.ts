import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The upgrade notes (docs/upgrade.md): each version from 0.6.0 in CHANGELOG.md has one, and they make one chain. */
const root = join(import.meta.dir, "..");
const FIRST = [0, 6, 0];
// 0.9.3 was tagged but could not build its image, so operators go from 0.9.2 to 0.9.4.
const SKIPS: Record<string, string> = { "0.9.4": "0.9.2", "0.21.1": "0.20.2" };

const KEYS: Record<string, RegExp> = {
  version: /^(\d+\.\d+\.\d+|unreleased)$/,
  from: /^\d+\.\d+\.\d+$/,
  deploy: /^(same-flags|new-flags)$/,
  "image-recipe": /^\d+$/,
  database: /^(none|additive|changes)$/,
  rollback: /^(yes|no)$/,
  cli: /^(any|update)$/,
};
const SECTIONS = ["## Before the deploy", "## The deploy", "## After the deploy", "## Checks", "## Rollback"];

const parts = (version: string) => version.split(".").map(Number);
const atLeast = (a: number[], b: number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;

function header(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) throw new Error("no header");
  return Object.fromEntries(match[1]!.split(/\r?\n/).map((line) => {
    const at = line.indexOf(":");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }));
}

describe("upgrade notes", () => {
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const versions = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)\s*$/gm)].map((m) => m[1]!);
  const unreleased = /^## Unreleased\s*$/m.test(changelog);
  const noted = versions.filter((v) => atLeast(parts(v), FIRST) >= 0);
  const names = [...(unreleased ? ["unreleased"] : []), ...noted];

  test("the changelog has its versions from new to old", () => {
    const sorted = [...versions].sort((a, b) => atLeast(parts(b), parts(a)));
    expect(versions).toEqual(sorted);
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
    expect(versions).toContain(pkg.version);
  });

  for (const name of names) {
    test(`docs/upgrades/${name}.md is complete`, () => {
      const path = join(root, "docs", "upgrades", `${name}.md`);
      expect(existsSync(path)).toBe(true);
      const text = readFileSync(path, "utf8");
      const values = header(text);
      for (const [key, pattern] of Object.entries(KEYS)) expect(`${key}: ${values[key]}`).toMatch(new RegExp(`^${key}: ${pattern.source.slice(1)}`));
      expect(values.version).toBe(name);
      for (const section of SECTIONS) expect(text).toContain(`\n${section}\n`);
      // The chain: "from" is the version below this one in the changelog.
      const below = name === "unreleased" ? versions[0] : versions[versions.indexOf(name) + 1];
      if (below) expect(values.from).toBe(SKIPS[name] ?? below);
    });
  }
});
