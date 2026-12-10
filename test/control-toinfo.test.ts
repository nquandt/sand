import { expect, test } from "bun:test";
import { toInfo } from "../src/backends/control.ts";
import type { CloudSandbox } from "../src/client/control.ts";

const base: CloudSandbox = {
  sandboxId: "sbx_1",
  name: "one",
  backend: "azure",
  location: "westus3",
  state: "running",
  endpoint: null,
  command: null,
  cloud: { ref: "sbx_1", generation: 2, image: "img", harness: "omp" },
  updatedAt: "2026-11-30T00:00:00Z",
};

test("a retired cloud sandbox is stopped for the engine, thus sand start makes new compute", () => {
  expect(toInfo({ ...base, state: "retired" })?.state).toBe("stopped");
  expect(toInfo({ ...base, state: "running" })?.state).toBe("running");
  expect(toInfo({ ...base, state: "lost" })).toBeNull();
  expect(toInfo({ ...base, cloud: null })).toBeNull();
});
