import { expect, test } from "bun:test";
import { startStatusResponder } from "../src/vendor/platform-status.ts";

// The status endpoint for the platform dashboard is optional (platform ADR 0009): no settings, or no iroh, and the
// service runs as before.
test("platform status: off without settings, and never throws", async () => {
  const lines: string[] = [];
  const status = startStatusResponder({ product: "sand", version: "0.0.0", env: {}, log: (line) => lines.push(line) });
  await status.ready;
  expect(status.state).toBe("off");
  await status.close();
  expect(lines).toEqual(["platform-status: off: PLATFORM_STATUS_KEY is not set"]);
});

test("platform status: off when iroh cannot load", async () => {
  const status = startStatusResponder({
    product: "sand",
    version: "0.0.0",
    env: { PLATFORM_STATUS_KEY: "a".repeat(64), PLATFORM_DASHBOARD_IDS: "b".repeat(64) },
    log: () => {},
    loadIroh: () => Promise.reject(new Error("no native module")),
  });
  await status.ready;
  expect(status.state).toBe("off");
  expect(status.reason).toContain("no native module");
});
