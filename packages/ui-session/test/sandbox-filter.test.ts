import { expect, test } from "bun:test";
import type { SandboxInfo } from "@sand/client-core/types.ts";
import { filterSandboxes, NO_SANDBOX_FILTER, shortSandboxId } from "../src/components/sandbox-list.tsx";

const sandbox = (id: string, name: string, extra: Partial<SandboxInfo> = {}): SandboxInfo => ({
  id, name, backend: { id: "azure", kind: "azure", label: "azure", state: "online" }, state: "running", reachable: true, chatSessionId: null,
  location: "x", owned: true, hasAgent: true, updatedAt: 1, createdAt: 1, labels: {}, repos: [], harness: "omp", ...extra,
});

const all = [
  sandbox("sbx_aaaaaaaa11", "api", { labels: { team: "core", env: "dev" }, repos: ["o/api"] }),
  sandbox("sbx_bbbbbbbb22", "api", { state: "stopped", labels: { team: "core" } }),
  sandbox("sbx_cccccccc33", "web", { labels: { team: "shop" }, repos: ["o/web"] }),
];
const ids = (filter: Partial<typeof NO_SANDBOX_FILTER>) => filterSandboxes(all, { ...NO_SANDBOX_FILTER, ...filter }).map((s) => s.id);

test("the Sandboxes page filters by name, label (all must match), status and repository; labels are only compared", () => {
  expect(ids({})).toHaveLength(3);
  expect(ids({ name: "AP" })).toEqual(["sbx_aaaaaaaa11", "sbx_bbbbbbbb22"]);
  expect(ids({ label: "team=core" })).toEqual(["sbx_aaaaaaaa11", "sbx_bbbbbbbb22"]);
  expect(ids({ label: "team=core  env=dev" })).toEqual(["sbx_aaaaaaaa11"]);
  expect(ids({ label: "env" })).toEqual(["sbx_aaaaaaaa11"]);
  expect(ids({ status: "stopped" })).toEqual(["sbx_bbbbbbbb22"]);
  expect(ids({ repo: "o/web" })).toEqual(["sbx_cccccccc33"]);
  expect(ids({ name: "web", label: "team=core" })).toEqual([]);
  expect(shortSandboxId("sbx_0123456789abcdef0123")).toBe("01234567");
});
