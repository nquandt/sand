import { beforeEach, describe, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { SandError, type SandboxSpec } from "../src/contract/types.ts";
import { Catalog } from "../src/engine/catalog.ts";
import { Engine, shortId } from "../src/engine/engine.ts";

const spec = (name: string, extra: Partial<SandboxSpec> = {}): SandboxSpec => ({
  name,
  backend: "fake",
  image: "fake:latest",
  ...extra,
});

async function codeOf(action: Promise<unknown>): Promise<string> {
  try {
    await action;
  } catch (error) {
    if (error instanceof SandError) return error.code;
    throw error;
  }
  return "no error";
}

describe("engine", () => {
  let backend: FakeBackend;
  let engine: Engine;

  beforeEach(() => {
    backend = new FakeBackend();
    engine = new Engine({ catalog: new Catalog(":memory:"), backends: [backend] });
  });

  test("create records a running sandbox with a stable ID", async () => {
    const record = await engine.create(spec("alpha", { project: "demo" }));
    expect(record.id).toMatch(/^sbx_[0-9a-f]{20}$/);
    expect(record.state).toBe("running");
    expect(record.generation).toBe(1);
    // Deprecated (0.20.0): the project is the plain label "project".
    expect(record.project).toBeNull();
    expect(record.spec.project).toBeUndefined();
    expect(record.spec.labels).toEqual({ project: "demo" });
    expect(engine.get("alpha")).toEqual(record);
    expect(engine.get(record.id)).toEqual(record);
    expect(engine.events("alpha").map((event) => event.type)).toEqual([
      "sandbox.creating",
      "sandbox.running",
    ]);
  });

  test("create rejects a name that is not valid", async () => {
    expect(await codeOf(engine.create(spec("Not Valid")))).toBe("invalid");
    expect(engine.list()).toHaveLength(0);
  });

  test("a name is not unique: a name selects the newest sandbox, an ID or a unique ID start selects any", async () => {
    const first = await engine.create(spec("alpha"));
    const second = await engine.create(spec("alpha"));
    expect(second.id).not.toBe(first.id);
    expect(engine.list()).toHaveLength(2);
    expect(engine.get("alpha").id).toBe(second.id);
    expect(engine.resolve("alpha").others.map((r) => r.id)).toEqual([first.id]);
    expect(engine.get(first.id).id).toBe(first.id);
    expect(engine.get(shortId(first.id)).id).toBe(first.id);
    expect(engine.get(`sbx_${shortId(first.id)}`).id).toBe(first.id);
    expect(await codeOf(Promise.resolve().then(() => engine.get("sbx_zzzz")))).toBe("not_found");
    // Too short to be an ID start.
    expect(await codeOf(Promise.resolve().then(() => engine.get(first.id.slice(4, 7))))).toBe("not_found");
  });

  test("an ID start that fits two sandboxes selects none", async () => {
    const catalog = new Catalog(":memory:");
    const local = new Engine({ catalog, backends: [backend] });
    const a = await local.create(spec("a"));
    const b = await local.create(spec("b"));
    catalog.insert({ ...a, id: "sbx_abcd0000000000000001", name: "c" });
    catalog.insert({ ...b, id: "sbx_abcd0000000000000002", name: "d" });
    expect(await codeOf(Promise.resolve().then(() => local.get("abcd")))).toBe("conflict");
    expect(local.get("abcd0000000000000002").name).toBe("d");
  });

  test("delete refuses a name that more than one sandbox has, and deletes one sandbox by its ID", async () => {
    const first = await engine.create(spec("alpha"));
    const second = await engine.create(spec("alpha"));
    expect(await codeOf(engine.delete("alpha"))).toBe("conflict");
    expect(engine.list()).toHaveLength(2);
    await engine.delete(first.id);
    expect(engine.list().map((r) => r.id)).toEqual([second.id]);
    // One sandbox with the name: the name is enough.
    await engine.delete("alpha");
    expect(engine.list()).toHaveLength(0);
  });

  test("labels: a create keeps them, setLabels changes them and keeps the sand labels", async () => {
    const record = await engine.create(spec("alpha", { labels: { team: "core" } }));
    expect(record.spec.labels).toEqual({ team: "core" });
    const changed = engine.setLabels(record.id, { env: "dev" });
    expect(engine.get(record.id).spec.labels).toEqual({ env: "dev" });
    expect(changed.spec.labels).toEqual({ env: "dev" });
  });

  test("create rejects a backend that is not available", async () => {
    expect(await codeOf(engine.create(spec("alpha", { backend: "docker" })))).toBe("unsupported");
    expect(engine.list()).toHaveLength(0);
  });

  test("a failed create leaves a failed record that the caller can delete", async () => {
    backend.create = async () => {
      throw new Error("no capacity");
    };
    expect(await codeOf(engine.create(spec("alpha")))).toBe("backend");
    expect(engine.get("alpha").state).toBe("failed");
    await engine.delete("alpha");
    expect(engine.list()).toHaveLength(0);
  });

  test("exec runs only in the running state", async () => {
    await engine.create(spec("alpha"));
    const result = await engine.exec("alpha", { argv: ["echo", "hi"] });
    expect(new TextDecoder().decode(result.stdout)).toBe("hi\n");
    await engine.stop("alpha");
    expect(await codeOf(engine.exec("alpha", { argv: ["echo", "hi"] }))).toBe("bad_state");
    expect(await codeOf(engine.exec("missing", { argv: ["true"] }))).toBe("not_found");
  });

  test("stop, start and suspend change the state and keep the files", async () => {
    await engine.create(spec("alpha"));
    await engine.putFile("alpha", "/workspace/a.txt", new TextEncoder().encode("data"));
    expect((await engine.stop("alpha")).state).toBe("stopped");
    expect((await engine.stop("alpha")).state).toBe("stopped");
    expect((await engine.start("alpha")).state).toBe("running");
    expect((await engine.suspend("alpha")).state).toBe("suspended");
    expect((await engine.start("alpha")).state).toBe("running");
    expect(new TextDecoder().decode(await engine.getFile("alpha", "/workspace/a.txt"))).toBe("data");
  });

  test("delete removes the placement and frees the name", async () => {
    await engine.create(spec("alpha"));
    await engine.delete("alpha");
    expect(await backend.list()).toHaveLength(0);
    expect(await codeOf(Promise.resolve().then(() => engine.get("alpha")))).toBe("not_found");
    await engine.create(spec("alpha"));
  });

  test("reconcile corrects the catalog from the backend", async () => {
    const alpha = await engine.create(spec("alpha"));
    const beta = await engine.create(spec("beta"));
    await backend.stop(alpha.placement!);
    await backend.remove(beta.placement!, { keepState: false });
    const changed = await engine.reconcile();
    expect(changed.map((record) => record.name).sort()).toEqual(["alpha", "beta"]);
    expect(engine.get("alpha").state).toBe("stopped");
    expect(engine.get("beta").state).toBe("failed");
    expect(engine.events("beta").at(-1)?.type).toBe("sandbox.lost");
    expect(await engine.reconcile()).toHaveLength(0);
  });
});
