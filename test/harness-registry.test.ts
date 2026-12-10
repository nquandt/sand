import { expect, test } from "bun:test";
import { getHarness, harnessNames } from "../src/harness/registry.ts";
import { usage } from "../src/cli/usage.ts";

test("a disabled harness is not in the list and is refused for new work", () => {
  expect(harnessNames()).toEqual(["omp"]);
  expect(() => getHarness("claude")).toThrow('unknown harness "claude"; available: omp');
  expect(getHarness("omp").name).toBe("omp");
});

test("a sandbox that already has a disabled harness still finds its adapter", () => {
  expect(getHarness("claude", { existing: true }).name).toBe("claude");
  expect(() => getHarness("nope", { existing: true })).toThrow('unknown harness "nope"');
});

test("the help text does not name a disabled harness", () => {
  const text = usage({ version: "0.0.0", defaultImage: "sand-base:latest", harnesses: harnessNames() });
  expect(text).not.toContain("claude");
});
