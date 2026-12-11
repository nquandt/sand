import { expect, test } from "bun:test";
import { dockerHostOf, isCloudRecord, showView } from "../src/cli/show.ts";
import type { SandboxRecord } from "../src/contract/types.ts";

const record = (backend: "azure" | "docker" | null): SandboxRecord => ({
  id: "sbx-1",
  name: "demo",
  project: null,
  spec: {} as SandboxRecord["spec"],
  state: "running",
  placement: backend ? ({ backend, ref: "r1", generation: 1 } as SandboxRecord["placement"]) : null,
  generation: 1,
  previous: null,
  imageVersion: 33,
  gateway: null,
  workspaces: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
});
const cloud = (dockerHost?: { ref: string; createdAt?: string; image?: string; network?: string }) => ({
  cloud: { ref: "c1", generation: 1, image: "sand-base", harness: null, ...(dockerHost ? { dockerHost } : {}) },
});

test("show gives the Docker host of a cloud sandbox with its disk image", () => {
  const shown = showView(record("azure"), cloud({ ref: "dh-1", createdAt: "2026-12-02T00:00:00Z", image: "sand-test", network: "n" }));
  expect(shown.dockerHost).toEqual({ ref: "dh-1", image: "sand-test", createdAt: "2026-12-02T00:00:00Z" });
  expect(shown.id).toBe("sbx-1");
  expect(JSON.parse(JSON.stringify(shown)).dockerHost.image).toBe("sand-test");
});

test("a Docker host made before 0.31.0 has no image: null", () => {
  expect(dockerHostOf(cloud({ ref: "dh-1", createdAt: "2026-12-02T00:00:00Z" }))).toEqual({ ref: "dh-1", image: null, createdAt: "2026-12-02T00:00:00Z" });
});

test("no Docker host now: dockerHost is null; no control plane answer: no key", () => {
  expect(showView(record("azure"), cloud()).dockerHost).toBeNull();
  expect(showView(record("azure"), { cloud: null }).dockerHost).toBeNull();
  expect("dockerHost" in showView(record("docker"))).toBe(false);
});

test("only a cloud placement asks the control plane", () => {
  expect(isCloudRecord(record("azure"))).toBe(true);
  expect(isCloudRecord(record("docker"))).toBe(false);
  expect(isCloudRecord(record(null))).toBe(false);
});
