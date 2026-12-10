import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OMP_SETUP_DONE } from "../src/harness/omp-setup.ts";

function run(config?: string): string {
  const home = mkdtempSync(join(tmpdir(), "sand-omp-setup-"));
  const file = join(home, ".omp", "agent", "config.yml");
  if (config !== undefined) {
    mkdirSync(join(home, ".omp", "agent"), { recursive: true });
    writeFileSync(file, config);
  }
  const result = Bun.spawnSync(["sh", "-c", OMP_SETUP_DONE], { env: { ...process.env, HOME: home } });
  expect(result.exitCode).toBe(0);
  return readFileSync(file, "utf8");
}

test("a new home gets the setup line and the 30 s MCP timeout", () => {
  const text = run();
  expect(text).toContain("setupVersion: 3");
  expect(text).toContain("mcp:\n  startupTimeoutMs: 30000");
});

test("the old default 10000 becomes 30000", () => {
  expect(run("setupVersion: 3\n\nmcp:\n  startupTimeoutMs: 10000\n")).toBe("setupVersion: 3\n\nmcp:\n  startupTimeoutMs: 30000\n");
});

test("a value that a person set stays", () => {
  expect(run("setupVersion: 3\nmcp:\n  startupTimeoutMs: 5000\n")).toBe("setupVersion: 3\nmcp:\n  startupTimeoutMs: 5000\n");
});

test("an mcp section with no timeout gets one", () => {
  expect(run("setupVersion: 3\nmcp:\n  other: 1\n")).toContain("mcp:\n  startupTimeoutMs: 30000\n  other: 1");
});
