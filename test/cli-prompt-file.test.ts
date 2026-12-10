// sand new --prompt-file: the prompt is the text of the file.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli/main.ts";

let dir: string;
let errors: string[];
let spy: ReturnType<typeof spyOn>;
const home = process.env.SAND_HOME;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sand-prompt-file-"));
  process.env.SAND_HOME = join(dir, "home");
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { errors.push(a.join(" ")); });
});
afterEach(() => {
  spy.mockRestore();
  if (home === undefined) delete process.env.SAND_HOME; else process.env.SAND_HOME = home;
  rmSync(dir, { recursive: true, force: true });
});

test("--prompt and --prompt-file together are invalid", async () => {
  const file = join(dir, "p.txt");
  writeFileSync(file, "do the work");
  expect(await main(["new", "x", "--backend", "fake", "--prompt", "a", "--prompt-file", file])).toBe(2);
  expect(errors.join("\n")).toContain("use --prompt or --prompt-file, not both");
});

test("a missing --prompt-file is invalid", async () => {
  expect(await main(["new", "x", "--backend", "fake", "--prompt-file", join(dir, "none.txt")])).toBe(2);
  expect(errors.join("\n")).toContain("--prompt-file");
});

test("--prompt-file gives the prompt: an empty file is an empty prompt", async () => {
  const file = join(dir, "empty.txt");
  writeFileSync(file, "  \n");
  expect(await main(["new", "x", "--backend", "fake", "--harness", "omp", "--prompt-file", file])).not.toBe(0);
  expect(errors.join("\n")).toContain("the prompt is empty");
});
