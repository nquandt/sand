import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configPath, readConfig, writeConfig } from "../src/client/config.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { CATALOG_SCHEMA, Catalog } from "../src/engine/catalog.ts";
import {
  API_VERSION,
  FEATURES,
  CLIENT_HEADER,
  CONFIG_SCHEMA,
  IMAGE_VERSION,
  REQUIRES,
  SERVICE_HEADER,
  VERSION,
  clientVersion,
  compareVersions,
  sameRelease,
} from "../src/version.ts";

const folder = () => mkdtempSync(join(tmpdir(), "sand-version-"));

test("compareVersions puts versions in the correct sequence", () => {
  expect(compareVersions("0.1.0", "0.1.0")).toBe(0);
  expect(compareVersions("0.9.0", "0.10.0")).toBeLessThan(0);
  expect(compareVersions("1.0.0", "0.99.99")).toBeGreaterThan(0);
  expect(compareVersions("0.2.0-rc.1", "0.2.0")).toBe(0);
});

test("clientVersion reads only the header of a sand CLI", () => {
  expect(clientVersion("sand/0.1.0")).toBe("0.1.0");
  expect(clientVersion("sand/1.2.3-rc.1")).toBe("1.2.3-rc.1");
  expect(clientVersion("curl/8.0")).toBeNull();
  expect(clientVersion(null)).toBeNull();
});

async function service(minClient?: string) {
  return new ControlPlane({
    store: new SqliteStore(":memory:"),
    verifier: { verify: async () => { throw new Error("no sign-in in this test"); } },
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    minClient,
  });
}

test("the service gives its versions with no sign-in", async () => {
  const response = await (await service("0.1.0")).fetch(new Request("http://control.test/v1/version"));
  expect(response.status).toBe(200);
  expect(response.headers.get(SERVICE_HEADER)).toBe(VERSION);
  expect(await response.json()).toEqual({ version: VERSION, api: API_VERSION, minClient: "0.1.0", image: IMAGE_VERSION, requires: REQUIRES, features: FEATURES });
});

test("the service refuses a CLI that is too old and tells the engineer to update", async () => {
  const plane = await service("0.5.0");
  const old = await plane.fetch(new Request("http://control.test/v1/me", { headers: { [CLIENT_HEADER]: "sand/0.4.9" } }));
  expect(old.status).toBe(426);
  const body = (await old.json()) as { error: { code: string; message: string } };
  expect(body.error.code).toBe("client_too_old");
  expect(body.error.message).toContain('Run "sand update"');

  // A CLI of the same version, and a client that is not a CLI, get the usual sign-in check.
  for (const headers of [{ [CLIENT_HEADER]: `sand/${VERSION}` }, {}] as Record<string, string>[]) {
    const response = await plane.fetch(new Request("http://control.test/v1/me", { headers }));
    expect(response.status).toBe(401);
  }
});

test("writeConfig writes the format number, and readConfig refuses a newer format", () => {
  const home = folder();
  writeConfig(home, { control: { url: "https://control.test" } });
  expect(JSON.parse(readFileSync(configPath(home), "utf8")).schema).toBe(CONFIG_SCHEMA);
  expect(readConfig(home).control?.url).toBe("https://control.test");

  writeFileSync(configPath(home), JSON.stringify({ schema: CONFIG_SCHEMA + 1 }));
  expect(() => readConfig(home)).toThrow(/sand update/);
});

test("the catalog upgrades an older file, keeps the image number, and refuses a newer format", () => {
  const path = join(folder(), "catalog.db");
  // A catalog from before the format number and the newer columns.
  const old = new Database(path, { create: true });
  old.exec(`CREATE TABLE sandboxes (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, project TEXT, state TEXT NOT NULL,
    generation INTEGER NOT NULL, spec TEXT NOT NULL, placement TEXT, workspace TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  old.exec(`INSERT INTO sandboxes VALUES ('sbx_1', 'one', NULL, 'stopped', 1, '{"name":"one","backend":"fake","image":"i"}', NULL, NULL, 't', 't')`);
  old.close();

  const catalog = new Catalog(path);
  const record = catalog.getByName("one")!;
  expect(record.imageVersion).toBeNull();
  catalog.update({ ...record, imageVersion: 3 });
  expect(catalog.getByName("one")!.imageVersion).toBe(3);
  expect(record.gateway).toBeNull();
  catalog.update({ ...record, gateway: "https://control.test" });
  expect(catalog.getByName("one")!.gateway).toBe("https://control.test");
  catalog.close();

  const raw = new Database(path);
  expect(raw.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(CATALOG_SCHEMA);
  // Format 2 (0.20.0): the name is not unique any more.
  expect(raw.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'sandboxes'").get()!.sql).not.toMatch(/UNIQUE/);
  raw.exec(`PRAGMA user_version = ${CATALOG_SCHEMA + 1}`);
  raw.close();
  expect(() => new Catalog(path)).toThrow(/sand update/);
});

test("a format 1 catalog becomes format 2: two sandboxes can have one name, and an old project is the label \"project\"", () => {
  const path = join(folder(), "catalog.db");
  const old = new Database(path, { create: true });
  old.exec(`CREATE TABLE sandboxes (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, project TEXT, state TEXT NOT NULL,
    generation INTEGER NOT NULL, spec TEXT NOT NULL, placement TEXT, workspace TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    previous TEXT, image_version INTEGER, gateway TEXT)`);
  old.exec(`INSERT INTO sandboxes VALUES ('sbx_1', 'one', 'demo', 'stopped', 1, '{"name":"one","backend":"fake","image":"i","project":"demo"}', NULL, NULL, '2026-01-01T00:00:00.000Z', 't', NULL, 2, NULL)`);
  old.exec(`PRAGMA user_version = 1`);
  old.close();

  const catalog = new Catalog(path);
  const first = catalog.getByName("one")!;
  expect(first.imageVersion).toBe(2);
  expect(first.spec.labels).toEqual({ project: "demo" });
  catalog.insert({ ...first, id: "sbx_2", createdAt: "2026-02-01T00:00:00.000Z" });
  expect(catalog.byName("one").map((record) => record.id)).toEqual(["sbx_2", "sbx_1"]);
  expect(catalog.getByName("one")!.id).toBe("sbx_2");
  catalog.close();
});

test("the CLI and the control plane must have the same major.minor", async () => {
  expect(sameRelease("0.16.0", "0.16.3")).toBe(true);
  expect(sameRelease("0.16.0", "0.15.9")).toBe(false);
  expect(sameRelease("1.16.0", "0.16.0")).toBe(false);
  const [major, minor] = VERSION.split(".").map(Number);
  const plane = await service("0.0.0");
  for (const [client, code] of [[`${major}.${minor! + 1}.0`, "client_too_new"], [`${major}.${minor! - 1}.0`, "client_too_old"]] as const) {
    const response = await plane.fetch(new Request("http://control.test/v1/me", { headers: { [CLIENT_HEADER]: `sand/${client}` } }));
    expect(response.status).toBe(426);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe(code);
    expect(body.error.message).toContain('Run "sand update"');
  }
  // Another patch number of the same release line is accepted.
  const patch = await plane.fetch(new Request("http://control.test/v1/me", { headers: { [CLIENT_HEADER]: `sand/${major}.${minor}.99` } }));
  expect(patch.status).toBe(401);
});
