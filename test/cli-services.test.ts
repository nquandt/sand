import { expect, test } from "bun:test";
import type { ServiceGrant, ServiceList } from "@sand/client-core/api.ts";
import { servicesCommand } from "../src/cli/services.ts";

const appId = "11111111-2222-4333-8444-555555555555";
const expiresAt = "2026-03-01T00:00:00.000Z";
const record: ServiceGrant = { appId, createdAt: "2025-12-01T00:00:00.000Z", expiresAt, revokedAt: null };
const list: ServiceList = {
  services: [
    { appId, name: "planner", modes: ["app", "delegated"], grant: record },
    { appId: "aaaaaaaa-2222-4333-8444-555555555555", name: "unused", modes: ["app"], grant: null },
  ],
  unlisted: [],
};

function client(calls: string[]) {
  return {
    async listServices() { return list; },
    async grantService(id: string) { calls.push(`grant:${id}`); return record; },
    async revokeService(id: string) { calls.push(`revoke:${id}`); },
  };
}

test("sand services prints the requested table columns and grant states", async () => {
  const output: string[] = [];
  const code = await servicesCommand(client([]), ["list"], { now: Date.parse("2026-01-01T00:00:00.000Z") }, (line) => output.push(line));
  expect(code).toBe(0);
  expect(output[0]?.split("\n")[0]).toMatch(/NAME\s+APP ID\s+MODES\s+GRANT\s+EXPIRES/);
  expect(output[0]).toContain("planner");
  expect(output[0]).toContain("active");
  expect(output[0]).toContain("2026-03-01");
  expect(output[0]).toContain("unused");
  expect(output[0]).toContain("not granted");
});
test("grant and revoke resolve a service name to its app ID", async () => {
  const calls: string[] = [];
  const output: string[] = [];
  const cli = client(calls);
  await servicesCommand(cli, ["grant", "Planner"], {}, (line) => output.push(line));
  await servicesCommand(cli, ["revoke", "planner"], {}, (line) => output.push(line));
  expect(calls).toEqual([`grant:${appId}`, `revoke:${appId}`]);
  expect(output).toEqual(["Granted planner until 2026-03-01.", "Revoked access for planner."]);
});

test("an unknown service name fails before a grant request", async () => {
  const calls: string[] = [];
  await expect(servicesCommand(client(calls), ["grant", "missing"])).rejects.toThrow('no configured service named "missing"');
  expect(calls).toEqual([]);
});
