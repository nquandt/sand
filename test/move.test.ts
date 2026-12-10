import { beforeEach, describe, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { localServers } from "../src/client/mcp.ts";
import { SandError, type Placement } from "../src/contract/types.ts";
import { Catalog } from "../src/engine/catalog.ts";
import { Engine } from "../src/engine/engine.ts";

const bytes = (value: string) => new TextEncoder().encode(value);
const text = (data: Uint8Array) => new TextDecoder().decode(data);

async function codeOf(action: Promise<unknown>): Promise<string> {
  try {
    await action;
  } catch (error) {
    if (error instanceof SandError) return error.code;
    throw error;
  }
  return "no error";
}

/** A backend that can fail at one step of a move. */
class FailingBackend extends FakeBackend {
  failAt: "create" | "stop" | null = null;
  override async create(request: Parameters<FakeBackend["create"]>[0]) {
    if (this.failAt === "create") throw new SandError("backend", "create failed");
    return super.create(request);
  }
  override async stop(placement: Placement) {
    if (this.failAt === "stop") throw new SandError("backend", "stop failed");
    return super.stop(placement);
  }
}

describe("move", () => {
  let local: FailingBackend;
  let cloud: FailingBackend;
  let catalog: Catalog;
  let engine: Engine;
  let now: Date;

  beforeEach(async () => {
    local = new FailingBackend({ kind: "docker" });
    cloud = new FailingBackend({ kind: "azure" });
    catalog = new Catalog(":memory:");
    now = new Date("2026-01-01T00:00:00Z");
    engine = new Engine({ catalog, backends: [local, cloud], now: () => now, rollbackHours: 24 });
    await engine.create({ name: "alpha", backend: "docker", image: "local-image", harness: "omp" });
    await engine.putFile("alpha", "/workspace/repo/a.txt", bytes("work"));
    await engine.putFile("alpha", "/state/home/.sand/token", bytes("token"), 0o600);
    await engine.putFile("alpha", "/tmp/scratch", bytes("temporary"));
  });

  test("a move makes an empty placement, stops the source and keeps it as the rollback copy", async () => {
    const before = engine.get("alpha");
    const moved = await engine.move("alpha", { backend: "azure", image: "cloud-image" });

    expect(moved.id).toBe(before.id);
    expect(moved.state).toBe("running");
    expect(moved.generation).toBe(2);
    expect(moved.placement).toMatchObject({ backend: "azure", generation: 2 });
    expect(moved.spec).toMatchObject({ backend: "azure", image: "cloud-image", harness: "omp" });
    expect(moved.previous).toEqual({
      placement: before.placement!,
      image: "local-image",
      imageVersion: null,
      expiresAt: "2026-01-02T00:00:00.000Z",
    });
    expect(engine.get("alpha")).toEqual(moved);

    // The engine copies no data: the bridge in the new placement restores the session from its checkpoint.
    expect(await codeOf(engine.getFile("alpha", "/workspace/repo/a.txt"))).toBe("not_found");
    expect(await codeOf(engine.getFile("alpha", "/state/home/.sand/token"))).toBe("not_found");
    // The source has its data, and it does not run.
    expect((await local.inspect(before.placement!))?.state).toBe("stopped");
    expect((await cloud.list())[0]).toMatchObject({ sandboxId: before.id, state: "running" });
    expect(engine.events("alpha").map((event) => event.type).slice(-2)).toEqual(["sandbox.moving", "sandbox.moved"]);
  });

  test("a move needs a different backend; a stopped sandbox can move and stays stopped at the source", async () => {
    expect(await codeOf(engine.move("alpha", { backend: "docker", image: "x" }))).toBe("invalid");
    expect(await codeOf(engine.move("alpha", { backend: "fake", image: "x" }))).toBe("unsupported");
    const before = engine.get("alpha");
    await engine.stop("alpha");
    const moved = await engine.move("alpha", { backend: "azure", image: "x" });
    expect(moved).toMatchObject({ state: "running", generation: 2 });
    expect((await local.inspect(before.placement!))?.state).toBe("stopped");
  });

  test("a move needs the lowest recipe of the request", async () => {
    const versioned = new FailingBackend({ kind: "docker" });
    const target = new FailingBackend({ kind: "azure", imageVersions: { "cloud-13": 13, "cloud-14": 14 } });
    const restore = new Engine({ catalog: new Catalog(":memory:"), backends: [versioned, target], now: () => now });
    await restore.create({ name: "gamma", backend: "docker", image: "local" });
    expect(await codeOf(restore.move("gamma", { backend: "azure", image: "cloud-13", minImageVersion: 14 }))).toBe("unsupported");
    expect(String(restore.events("gamma").at(-1)?.data.error)).toContain("needs the recipe 14");
    expect((await restore.move("gamma", { backend: "azure", image: "cloud-14", minImageVersion: 14 })).imageVersion).toBe(14);
  });

  test("new compute (a roll, a start after a retirement) gives the catalog its image recipe", async () => {
    const cloud = new FailingBackend({ kind: "azure", imageVersions: { "cloud-15": 15 } });
    const rolled = new Engine({ catalog: new Catalog(":memory:"), backends: [cloud], now: () => now });
    const made = await rolled.create({ name: "delta", backend: "azure", image: "cloud-15" });
    expect(made.imageVersion).toBe(15);
    // The control plane made new compute on recipe 17 for the same placement.
    await cloud.putFile(made.placement!, "/etc/sand-image", new TextEncoder().encode("17\n"), 0o644);
    expect((await rolled.refreshImageVersion("delta")).imageVersion).toBe(17);
    expect(rolled.get("delta").imageVersion).toBe(17);
    // The recipe of the roll answer needs no exec.
    expect((await rolled.refreshImageVersion("delta", 18)).imageVersion).toBe(18);
  });

  for (const step of ["create", "stop"] as const) {
    test(`a failure at "${step}" leaves the source in control`, async () => {
      const before = engine.get("alpha");
      (step === "stop" ? local : cloud).failAt = step;
      expect(await codeOf(engine.move("alpha", { backend: "azure", image: "cloud-image" }))).toBe("backend");

      const after = engine.get("alpha");
      expect(after).toMatchObject({
        state: "running",
        generation: 1,
        placement: before.placement,
        spec: before.spec,
        previous: null,
        imageVersion: null,
      });
      expect(await cloud.list()).toHaveLength(0);
      expect((await local.inspect(before.placement!))?.state).toBe("running");
      expect(text(await engine.getFile("alpha", "/workspace/repo/a.txt"))).toBe("work");
      expect(engine.events("alpha").at(-1)?.type).toBe("sandbox.move_failed");

      // The same move is possible after the cause is gone.
      local.failAt = cloud.failAt = null;
      expect((await engine.move("alpha", { backend: "azure", image: "cloud-image" })).generation).toBe(2);
    });
  }

  test("a move to an image of an older recipe fails, and the source stays in control", async () => {
    const versioned = new FailingBackend({ kind: "docker", imageVersions: { "local-10": 10 } });
    const target = new FailingBackend({ kind: "azure", imageVersions: { "cloud-9": 9, "cloud-10": 10, "cloud-11": 11 } });
    const parity = new Engine({ catalog: new Catalog(":memory:"), backends: [versioned, target], now: () => now });
    const made = await parity.create({ name: "beta", backend: "docker", image: "local-10" });
    expect(made.imageVersion).toBe(10);
    await parity.putFile("beta", "/workspace/a.txt", bytes("work"));

    for (const image of ["cloud-9", "no-recipe"]) {
      expect(await codeOf(parity.move("beta", { backend: "azure", image }))).toBe("unsupported");
      expect(parity.get("beta")).toMatchObject({ state: "running", generation: 1, placement: made.placement, imageVersion: 10 });
      expect(await target.list()).toHaveLength(0);
      expect((await versioned.inspect(made.placement!))?.state).toBe("running");
    }
    const failed = parity.events("beta").at(-1);
    expect(failed?.type).toBe("sandbox.move_failed");
    expect(String(failed?.data.error)).toContain("recipe 10 or newer");

    // The same recipe or a newer recipe is correct.
    const moved = await parity.move("beta", { backend: "azure", image: "cloud-11" });
    expect(moved.imageVersion).toBe(11);
    expect(moved.previous?.imageVersion).toBe(10);
    const back = await parity.rollback("beta");
    expect(back.imageVersion).toBe(10);
    expect((await parity.move("beta", { backend: "azure", image: "cloud-10" })).imageVersion).toBe(10);
  });

  test("a sandbox with no known recipe can move to any image", async () => {
    expect((await engine.move("alpha", { backend: "azure", image: "cloud-image" })).imageVersion).toBeNull();
  });

  test("a rollback gives control to the source again, and no data is lost", async () => {
    const first = engine.get("alpha").placement!;
    const moved = await engine.move("alpha", { backend: "azure", image: "cloud-image" });
    // The restore of the bridge puts the work into the new placement; here the test writes it.
    await engine.putFile("alpha", "/workspace/repo/a.txt", bytes("work after the move"));

    const back = await engine.rollback("alpha");
    expect(back.placement).toEqual(first);
    expect(back.generation).toBe(3);
    expect(back.spec).toMatchObject({ backend: "docker", image: "local-image" });
    expect(back.previous?.placement).toEqual(moved.placement!);
    expect(text(await engine.getFile("alpha", "/workspace/repo/a.txt"))).toBe("work");
    expect((await cloud.inspect(moved.placement!))?.state).toBe("stopped");

    // A second rollback goes to the placement of the move.
    const forward = await engine.rollback("alpha");
    expect(forward.placement).toEqual(moved.placement!);
    expect(text(await engine.getFile("alpha", "/workspace/repo/a.txt"))).toBe("work after the move");
    expect(await codeOf(engine.rollback("alpha").then(() => engine.discardRollback("alpha")))).toBe("no error");
    expect(await codeOf(engine.rollback("alpha"))).toBe("bad_state");
  });

  test("a move back removes the old rollback copy first", async () => {
    const first = engine.get("alpha").placement!;
    const moved = await engine.move("alpha", { backend: "azure", image: "cloud-image" });
    await engine.putFile("alpha", "/workspace/new.txt", bytes("new"));
    const back = await engine.move("alpha", { backend: "docker", image: "local-image" });

    expect(back.generation).toBe(3);
    expect(await local.inspect(first)).toBeNull();
    expect(back.previous?.placement).toEqual(moved.placement!);
    expect(await local.list()).toHaveLength(1);
    expect(await codeOf(engine.getFile("alpha", "/workspace/new.txt"))).toBe("not_found");
  });

  test("reconcile removes a rollback copy after its time, and delete removes it too", async () => {
    const first = engine.get("alpha").placement!;
    await engine.move("alpha", { backend: "azure", image: "cloud-image" });
    expect(await engine.reconcile()).toHaveLength(0);
    now = new Date("2026-01-02T00:00:01Z");
    expect((await engine.reconcile()).map((record) => record.name)).toEqual(["alpha"]);
    expect(engine.get("alpha").previous).toBeNull();
    expect(await local.inspect(first)).toBeNull();

    await engine.move("alpha", { backend: "docker", image: "local-image" });
    await engine.delete("alpha");
    expect(await local.list()).toHaveLength(0);
    expect(await cloud.list()).toHaveLength(0);
  });

  test("abort repairs a move that did not complete", async () => {
    const record = engine.get("alpha");
    // The CLI process stopped after the new placement existed.
    await cloud.create({ sandboxId: record.id, generation: 2, spec: { ...record.spec, backend: "azure" } });
    record.state = "moving";
    catalog.update(record);

    expect(await codeOf(engine.move("alpha", { backend: "azure", image: "x" }))).toBe("bad_state");
    expect(await codeOf(engine.exec("alpha", { argv: ["true"] }))).toBe("bad_state");
    const repaired = await engine.abortMove("alpha");
    expect(repaired).toMatchObject({ state: "running", generation: 1, placement: record.placement });
    expect(await cloud.list()).toHaveLength(0);
    expect(await codeOf(engine.abortMove("alpha"))).toBe("bad_state");
  });

  test("a catalog of an older version gets the new column", () => {
    // The table of the first version had no "previous" column.
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const path = `${process.env.TEMP ?? "/tmp"}/sand-old-${crypto.randomUUID()}.db`;
    const old = new Database(path, { create: true });
    old.exec(`CREATE TABLE sandboxes (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, project TEXT, state TEXT NOT NULL,
      generation INTEGER NOT NULL, spec TEXT NOT NULL, placement TEXT, workspace TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    old.exec(`INSERT INTO sandboxes VALUES ('sbx_1', 'old', NULL, 'running', 1,
      '{"name":"old","backend":"docker","image":"i"}', '{"backend":"docker","ref":"r","generation":1}', NULL, 't', 't')`);
    old.close();
    const upgraded = new Catalog(path);
    expect(upgraded.getByName("old")?.previous).toBeNull();
    upgraded.close();
  });
});

describe("MCP servers at a move", () => {
  test("only a server at an address of the local computer is named", () => {
    const file = JSON.stringify({
      mcpServers: {
        remote: { type: "http", url: "https://mcp.example.com/mcp" },
        "local-http": { url: "http://localhost:8931/mcp" },
        "host-tool": { command: "npx", args: ["mcp-remote", "http://host.docker.internal:3000/sse"] },
        program: { command: "npx", args: ["-y", "@playwright/mcp"] },
      },
      projects: { "/workspace/api": { mcpServers: { db: { url: "http://127.0.0.1:5000" } } } },
    });
    expect(localServers("/state/home/.claude.json", file).map((server) => server.name)).toEqual([
      "local-http",
      "host-tool",
      "db",
    ]);
    expect(localServers("x", "not json")).toEqual([]);
  });
});
