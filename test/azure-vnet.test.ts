import { afterAll, beforeAll, expect, test } from "bun:test";
import { AzureBackend } from "../src/backends/azure.ts";

// The VNet connection of new compute (docs/docker-design.md, "Slice 3 of the relay: built"): with a VNet connection
// the manifest of a sandbox and of a Docker host has `customerVnetConnectionName`; with none, it has no such field.
// A local copy of the API takes the create and refuses it (the test needs only the manifest).

const DISK = "11111111-2222-3333-4444-555555555555";
const LIMITS = { cpus: 2, memoryMb: 4096, diskGb: 20 };
let server: ReturnType<typeof Bun.serve>;
const manifests: Record<string, unknown>[] = [];
const saved = { endpoint: process.env.SAND_AZURE_ENDPOINT, token: process.env.SAND_AZURE_TOKEN, vnet: process.env.SAND_AZURE_VNET_CONNECTION };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method === "PUT") manifests.push((await request.json()) as Record<string, unknown>);
      return Response.json({ title: "Refused", detail: "a test" }, { status: 400 });
    },
  });
  process.env.SAND_AZURE_ENDPOINT = `http://127.0.0.1:${server.port}`;
  process.env.SAND_AZURE_TOKEN = "test-token";
  delete process.env.SAND_AZURE_VNET_CONNECTION;
});

afterAll(() => {
  server.stop(true);
  for (const [name, value] of [["SAND_AZURE_ENDPOINT", saved.endpoint], ["SAND_AZURE_TOKEN", saved.token], ["SAND_AZURE_VNET_CONNECTION", saved.vnet]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const settings = { subscription: "sub", resourceGroup: "rg", group: "grp", region: "nowhere" };
const sandbox = (backend: AzureBackend) =>
  backend.create({ sandboxId: "sbx_1", generation: 0, spec: { name: "a", image: DISK, limits: LIMITS } } as Parameters<AzureBackend["create"]>[0]).catch(() => undefined);
const dockerHost = (backend: AzureBackend) =>
  backend.dockerHosts.create({ sandboxId: "sbx_1", userId: "u", name: "a", image: DISK, limits: LIMITS, egress: { mode: "open", allowHosts: [] } }).catch(() => undefined);

test("with a VNet connection, a sandbox and a Docker host are made in it", async () => {
  manifests.length = 0;
  const backend = new AzureBackend({ settings, vnetConnection: "sand-relay" });
  await sandbox(backend);
  await dockerHost(backend);
  expect(manifests.map((manifest) => manifest.customerVnetConnectionName)).toEqual(["sand-relay", "sand-relay"]);
});

test("the setting SAND_AZURE_VNET_CONNECTION gives the connection", async () => {
  manifests.length = 0;
  process.env.SAND_AZURE_VNET_CONNECTION = "from-env";
  try {
    await sandbox(new AzureBackend({ settings }));
  } finally {
    delete process.env.SAND_AZURE_VNET_CONNECTION;
  }
  expect(manifests[0]!.customerVnetConnectionName).toBe("from-env");
});

test("with no VNet connection the manifest has no such field (the sandboxes of today)", async () => {
  manifests.length = 0;
  const backend = new AzureBackend({ settings });
  await sandbox(backend);
  await dockerHost(backend);
  expect(manifests.length).toBe(2);
  for (const manifest of manifests) expect("customerVnetConnectionName" in manifest).toBe(false);
});
