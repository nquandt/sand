// The option `sand new --credentials` was removed in 0.12.0: the credentials mode follows the control plane address.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli/main.ts";

let dir: string;
let errors: string[];
let errorSpy: ReturnType<typeof spyOn>;
let logSpy: ReturnType<typeof spyOn>;
const home = process.env.SAND_HOME;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sand-credentials-removed-"));
  process.env.SAND_HOME = join(dir, "home");
  errors = [];
  errorSpy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { errors.push(a.join(" ")); });
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  errorSpy.mockRestore();
  logSpy.mockRestore();
  if (home === undefined) delete process.env.SAND_HOME; else process.env.SAND_HOME = home;
  rmSync(dir, { recursive: true, force: true });
});

test("sand new --credentials fails: the option was removed", async () => {
  for (const mode of ["outside", "inside", "bad"]) {
    errors = [];
    expect(await main(["new", "x", "--backend", "fake", "--credentials", mode])).toBe(2);
    const text = errors.join("\n");
    expect(text).toContain("--credentials was removed in 0.12.0");
    expect(text).toContain("follows the control plane address");
  }
});

test("sand agent --new --credentials fails before it makes a sandbox", async () => {
  expect(await main(["agent", "x", "--new", "--backend", "fake", "--credentials", "outside"])).toBe(2);
  expect(errors.join("\n")).toContain("--credentials was removed in 0.12.0");
});

test("the help has no --credentials", async () => {
  const { usage } = await import("../src/cli/usage.ts");
  expect(usage({ version: "0", defaultImage: "i", harnesses: ["omp"] })).not.toContain("--credentials");
});

test("the profile key credentials: set fails, unset removes it, and sand new ignores it", async () => {
  const sandHome = process.env.SAND_HOME!;
  expect(await main(["profile", "set", "work", "credentials", "inside"])).not.toBe(0);
  expect(errors.join("\n")).toContain('"credentials" was removed in 0.12.0');

  mkdirSync(sandHome, { recursive: true });
  const config = join(sandHome, "config.json");
  writeFileSync(config, JSON.stringify({ profiles: { work: { harness: "omp", credentials: "inside" } } }));
  errors = [];
  expect(await main(["new", "x", "--backend", "fake", "--profile", "work"])).toBe(0);
  expect(errors.join("\n")).toContain('the profile "work" has the key "credentials"; sand ignores it');

  expect(await main(["profile", "unset", "work", "credentials"])).toBe(0);
  expect(JSON.parse(readFileSync(config, "utf8")).profiles.work).toEqual({ harness: "omp" });
});
