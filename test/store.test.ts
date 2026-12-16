import { describe, expect, test } from "bun:test";
import { type ConnectionGrant, MAX_ACTIVITY_ROWS, SqliteStore, type Store } from "../src/control/store.ts";
import { openDbStore } from "../src/control/store-db.ts";
import { memoryDb, openTestStores, storeKinds } from "./test-db.ts";

/**
 * The checks of the store: the file store (SqliteStore), the control store over Db on a local SQLite database, and with
 * SAND_TEST_SQLITELESS_URL the same on sqliteless (test-db.ts).
 */

const stores: [string, () => Promise<Store>][] = storeKinds.map((kind) => [kind, async () => (await openTestStores(kind)).store]);

for (const [name, open] of stores) {
  describe(`store: ${name}`, () => {
    // Each run uses new identifiers, thus old rows in a shared database do not matter.
    const run = crypto.randomUUID();
    const alice = `alice-${run}`;

    test("durable admission overrides retain disabled tombstones", async () => {
      const store = await open();
      const objectId = crypto.randomUUID();
      try {
        expect(await store.getAdmission(objectId)).toBeNull();
        const entry = { objectId, email: "o'hara@example.test", enabled: true, updatedAt: "2026-01-01T00:00:00.000Z" };
        await store.putAdmission({ ...entry, objectId: objectId.toUpperCase() });
        expect(await store.getAdmission(objectId.toUpperCase())).toEqual(entry);
        const disabled = { ...entry, enabled: false, updatedAt: "2026-01-02T00:00:00.000Z" };
        await store.putAdmission(disabled);
        expect(await store.getAdmission(objectId)).toEqual(disabled);
        expect((await store.listAdmissions()).filter((row) => row.objectId === objectId)).toEqual([disabled]);
      } finally {
        await store.close?.();
      }
    });

    test("users and logins", async () => {
      const store = await open();
      await store.upsertUser({ id: alice, tenant: "t", login: "a" });
      await store.upsertUser({ id: alice, tenant: "t", login: "alice" });
      expect(await store.getUser(alice)).toEqual({ id: alice, tenant: "t", login: "alice" });
      expect(await store.getUser(`nobody-${run}`)).toBeNull();

      const login = {
        userId: alice,
        provider: "p1",
        sealed: "v1.x.y",
        status: "ok" as const,
        refreshAt: "2026-01-01T01:00:00.000Z",
        lastError: null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      await store.putCredential(login);
      await store.putCredential({ ...login, provider: "p2", refreshAt: null });
      await store.putCredential({ ...login, sealed: "v1.new" });
      expect(await store.getCredential(alice, "p1")).toEqual({ ...login, sealed: "v1.new" });
      expect((await store.listCredentials(alice)).map((c) => c.provider)).toEqual(["p1", "p2"]);

      const mine = (rows: { userId: string }[]) => rows.filter((row) => row.userId === alice).length;
      expect(mine(await store.dueCredentials("2026-01-01T00:59:00.000Z", 1000))).toBe(0);
      expect(mine(await store.dueCredentials("2026-01-01T01:00:00.000Z", 1000))).toBe(1);
      await store.putCredential({ ...login, status: "needs_login" });
      expect(mine(await store.dueCredentials("2027-01-01T00:00:00.000Z", 1000))).toBe(0);

      expect(await store.deleteCredential(alice, "p1")).toBe(true);
      expect(await store.deleteCredential(alice, "p1")).toBe(false);
    });

    test("sandbox records", async () => {
      const store = await open();
      const entry = {
        userId: alice, sandboxId: "sbx_r1", name: "one", backend: "docker", location: "laptop",
        endpoint: "abc", state: "running", command: ["sand-session", "omp"], cloud: null, identity: null,
        credentialsOutside: false, updatedAt: "2026-01-01T00:00:00.000Z",
      };
      await store.putSandbox(entry);
      const cloud = { ref: "ref-1", generation: 2, image: "sand-base", harness: "omp" };
      const changed = { ...entry, state: "stopped", command: null, cloud, identity: "agent-x-dev", credentialsOutside: true };
      await store.putSandbox(changed);
      // 0.20.0: a record has labels and a create time; a second put keeps the create time.
      const read = { ...changed, labels: {}, createdAt: entry.updatedAt };
      expect(await store.getSandbox(alice, "sbx_r1")).toEqual(read);
      expect(await store.listSandboxes(alice)).toHaveLength(1);
      expect(await store.listSandboxes("nobody")).toEqual([]);

      // The rules record: only setSandboxRules changes it, and putSandbox keeps it.
      const rules = { hash: "h1", ref: "ref-1", generation: 2, shape: "s1" };
      await store.setSandboxRules(alice, "sbx_r1", rules);
      expect(await store.getSandbox(alice, "sbx_r1")).toEqual({ ...read, rules });
      await store.putSandbox({ ...changed, state: "running" });
      expect((await store.getSandbox(alice, "sbx_r1"))?.rules).toEqual(rules);
      await store.setSandboxRules(alice, "sbx_r1", null);
      expect(await store.getSandbox(alice, "sbx_r1")).toEqual({ ...read, state: "running" });

      // Labels: setSandboxLabels changes them, a put with no labels keeps them, a put with labels replaces them.
      expect(await store.setSandboxLabels(alice, "sbx_r1", { team: "core" })).toBe(true);
      expect(await store.setSandboxLabels("nobody", "sbx_r1", { team: "core" })).toBe(false);
      await store.putSandbox({ ...changed, state: "stopped" });
      expect((await store.getSandbox(alice, "sbx_r1"))?.labels).toEqual({ team: "core" });
      await store.putSandbox({ ...changed, labels: { env: "dev" }, createdAt: "2027-01-01T00:00:00.000Z" });
      const relabeled = await store.getSandbox(alice, "sbx_r1");
      expect(relabeled?.labels).toEqual({ env: "dev" });
      expect(relabeled?.createdAt).toBe(entry.updatedAt);
      // Two records with one name: the list has the newest first.
      await store.putSandbox({ ...entry, sandboxId: "sbx_r2", createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z" });
      expect((await store.listSandboxes(alice)).map((e) => e.sandboxId)).toEqual(["sbx_r2", "sbx_r1"]);
      expect(await store.deleteSandbox(alice, "sbx_r2")).toBe(true);
      expect(await store.deleteSandbox(alice, "sbx_r1")).toBe(true);
      expect(await store.deleteSandbox(alice, "sbx_r1")).toBe(false);
    });

    test("activity rows: order, pages, limit, and delete with the sandbox", async () => {
      const store = await open();
      try {
        const row = (sandboxId: string, i: number) => ({
          userId: alice, sandboxId, at: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}.000Z`,
          type: "startup.step", data: { step: `s${i}`, lines: ["a"] },
        });
        // Rows before the record: a create writes rows before cloud.create returns.
        expect(await store.addActivity(row("sbx_a1", 1))).toBe(1);
        expect(await store.addActivity(row("sbx_a1", 2))).toBe(2);
        expect(await store.addActivity(row("sbx_a2", 3))).toBe(1);
        const all = await store.listActivity(alice, "sbx_a1", 0, 100);
        expect(all.map((r) => r.seq)).toEqual([1, 2]);
        expect(all[0]).toEqual({ seq: 1, at: "2026-01-01T00:00:01.000Z", type: "startup.step", data: { step: "s1", lines: ["a"] } });
        expect((await store.listActivity(alice, "sbx_a1", 1, 100)).map((r) => r.seq)).toEqual([2]);
        expect((await store.listActivity(alice, "sbx_a1", 0, 1)).map((r) => r.seq)).toEqual([1]);
        expect(await store.listActivity(`nobody-${run}`, "sbx_a1", 0, 100)).toEqual([]);

        // The record and its rows go together.
        await store.putSandbox({
          userId: alice, sandboxId: "sbx_a1", name: "a1", backend: "azure", location: "x", endpoint: null, state: "running",
          command: null, cloud: null, identity: null, credentialsOutside: false, updatedAt: "2026-01-01T00:00:00.000Z",
        });
        expect(await store.deleteSandbox(alice, "sbx_a1")).toBe(true);
        expect(await store.listActivity(alice, "sbx_a1", 0, 100)).toEqual([]);
        expect((await store.listActivity(alice, "sbx_a2", 0, 100)).length).toBe(1);
      } finally {
        await store.close?.();
      }
    });

    test("activity rows: only the last MAX_ACTIVITY_ROWS stay", async () => {
      const store = await open();
      try {
        const total = MAX_ACTIVITY_ROWS + 5;
        for (let i = 1; i <= total; i++) {
          await store.addActivity({ userId: alice, sandboxId: "sbx_many", at: "2026-01-01T00:00:00.000Z", type: "sandbox.lifecycle", data: { i } });
        }
        const rows = await store.listActivity(alice, "sbx_many", 0, total);
        expect(rows).toHaveLength(MAX_ACTIVITY_ROWS);
        expect(rows[0]!.seq).toBe(6);
        expect(rows.at(-1)!.seq).toBe(total);
      } finally {
        await store.close?.();
      }
    }, 60_000);

    test("sandbox tokens and the revoke of children", async () => {
      const store = await open();
      const token = (hash: string, sandboxId: string, parentHash: string | null, userId = alice) => ({
        hash: `${hash}-${run}`,
        userId,
        sandboxId,
        parentHash: parentHash && `${parentHash}-${run}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        revokedAt: null,
      });
      await store.putSandboxToken(token("root", "root", null));
      await store.putSandboxToken(token("child", "child", "root"));
      await store.putSandboxToken(token("grandchild", "grandchild", "child"));
      await store.putSandboxToken(token("other", "other", null));
      await store.putSandboxToken(token("foreign", "root", null, `bob-${run}`));

      expect(await store.revokeSandbox(alice, "root", "2026-01-02T00:00:00.000Z")).toBe(3);
      expect(await store.revokeSandbox(alice, "root", "2026-01-03T00:00:00.000Z")).toBe(0);
      expect((await store.getSandboxToken(`grandchild-${run}`))?.revokedAt).toBe("2026-01-02T00:00:00.000Z");
      expect((await store.getSandboxToken(`other-${run}`))?.revokedAt).toBeNull();
      expect((await store.getSandboxToken(`foreign-${run}`))?.revokedAt).toBeNull();
    });

    test("the replace of one token keeps its children", async () => {
      const store = await open();
      const token = (hash: string, sandboxId: string, parentHash: string | null) => ({
        hash: `${hash}-${run}`,
        userId: alice,
        sandboxId,
        parentHash: parentHash && `${parentHash}-${run}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        revokedAt: null,
      });
      await store.putSandboxToken(token("p1", "parent", null));
      await store.putSandboxToken(token("c1", "kid", "p1"));
      await store.putSandboxToken(token("p2", "parent", null));

      expect(await store.replaceSandboxToken(`p1-${run}`, `p2-${run}`, "2026-01-02T00:00:00.000Z")).toBe(1);
      expect((await store.getSandboxToken(`p1-${run}`))?.revokedAt).toBe("2026-01-02T00:00:00.000Z");
      expect(await store.getSandboxToken(`c1-${run}`)).toEqual({ ...token("c1", "kid", "p2"), revokedAt: null });
      expect(await store.replaceSandboxToken(`p1-${run}`, `p2-${run}`, "2026-01-03T00:00:00.000Z")).toBe(0);
      // With no next token: only the one token.
      expect(await store.replaceSandboxToken(`p2-${run}`, null, "2026-01-04T00:00:00.000Z")).toBe(1);
      expect((await store.getSandboxToken(`c1-${run}`))?.revokedAt).toBeNull();
      // The revoke of the sandbox still finds the child.
      expect(await store.revokeSandbox(alice, "parent", "2026-01-05T00:00:00.000Z")).toBe(1);
      expect((await store.getSandboxToken(`c1-${run}`))?.revokedAt).toBe("2026-01-05T00:00:00.000Z");
    });

    test("the audit record gives the newest entry first", async () => {
      const store = await open();
      await store.audit({ at: "2026-01-01T00:00:00.000Z", actor: `user:${alice}`, action: "first", detail: {} });
      await store.audit({ at: "2026-01-01T00:00:01.000Z", actor: `user:${alice}`, action: "second", detail: { n: 1 } });
      const [newest, older] = await store.listAudit(2);
      expect(newest).toEqual({ at: "2026-01-01T00:00:01.000Z", actor: `user:${alice}`, action: "second", detail: { n: 1 } });
      expect(older?.action).toBe("first");
    });

    test("findAudit: one action, filters on fields of the detail and the time, the newest first", async () => {
      const store = await open();
      const action = `git.failed.${run}`;
      const add = (at: string, detail: Record<string, unknown>) => store.audit({ at, actor: `user:${alice}`, action, detail });
      await add("2026-02-01T00:00:00.000Z", { requestId: "git_a", sandboxId: "sbx-1", userId: alice, upstream: { status: 403 } });
      await add("2026-02-01T00:00:01.000Z", { requestId: "git_b", sandboxId: "sbx-2", userId: alice });
      await add("2026-02-01T00:00:02.000Z", { requestId: "git_c", sandboxId: "sbx-1", userId: "bob" });
      await store.audit({ at: "2026-02-01T00:00:03.000Z", actor: `user:${alice}`, action: "other", detail: { requestId: "git_a" } });
      const ids = async (filter: Partial<Parameters<typeof store.findAudit>[0]>) =>
        (await store.findAudit({ action, limit: 10, ...filter })).map((entry) => entry.detail.requestId);
      expect(await ids({})).toEqual(["git_c", "git_b", "git_a"]);
      expect(await ids({ detail: { requestId: "git_a" } })).toEqual(["git_a"]);
      expect(await ids({ detail: { sandboxId: "sbx-1", userId: alice } })).toEqual(["git_a"]);
      expect(await ids({ since: "2026-02-01T00:00:01.000Z" })).toEqual(["git_c", "git_b"]);
      expect(await ids({ limit: 1 })).toEqual(["git_c"]);
      expect((await store.findAudit({ action, limit: 10, detail: { requestId: "git_a" } }))[0]!.detail.upstream).toEqual({ status: 403 });
      // A field name goes into the JSON path, thus only plain names are permitted.
      await expect(store.findAudit({ action, limit: 1, detail: { "a') OR ('1": "x" } })).rejects.toThrow("not a detail field");
    });

    test("connection grants: put, get, the open ones of a sandbox, and the revoke", async () => {
      const store = await open();
      const id = `grt_${run.replaceAll("-", "").slice(0, 24)}`;
      const other = `grt_${run.replaceAll("-", "").slice(8, 32)}`;
      const grant: ConnectionGrant = {
        id,
        userId: alice,
        kind: "docker",
        source: { sandboxId: "sbx_agent", dockerHost: "host-ref" },
        audience: { kind: "sandbox", id: "sbx_agent" },
        sourceEndpoint: null,
        audienceEndpoint: "ab".repeat(32),
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: null,
        revokedAt: null,
        endReason: null,
      };
      expect(await store.getConnectionGrant(id)).toBeNull();
      await store.putConnectionGrant(grant);
      expect(await store.getConnectionGrant(id)).toEqual(grant);
      // The put of the same ID changes it (the listener gave its endpoint).
      await store.putConnectionGrant({ ...grant, sourceEndpoint: "cd".repeat(32) });
      expect((await store.getConnectionGrant(id))?.sourceEndpoint).toBe("cd".repeat(32));
      // A grant of the later kinds: a port of another sandbox, with an expiry.
      const expose: ConnectionGrant = {
        ...grant,
        id: other,
        kind: "expose",
        source: { sandboxId: "sbx_server", port: 8080 },
        audience: { kind: "sandbox", id: "sbx_agent" },
        expiresAt: "2026-01-02T00:00:00.000Z",
      };
      await store.putConnectionGrant(expose);
      expect(await store.getConnectionGrant(other)).toEqual(expose);
      // A sandbox finds the grants where it is the source or the audience.
      expect((await store.openConnectionGrants(alice, "sbx_agent")).map((item) => item.id).sort()).toEqual([id, other].sort());
      expect((await store.openConnectionGrants(alice, "sbx_server")).map((item) => item.id)).toEqual([other]);
      expect(await store.openConnectionGrants(`nobody-${run}`, "sbx_agent")).toEqual([]);
      expect((await store.openConnectionGrants(alice)).length).toBe(2);
      expect((await store.openConnectionGrants()).some((item) => item.id === id)).toBe(true);
      // The revoke: once, with its reason; then the grant is not open.
      expect(await store.revokeConnectionGrant(id, "2026-01-01T01:00:00.000Z", "sandbox stopped")).toBe(true);
      expect(await store.revokeConnectionGrant(id, "2026-01-01T02:00:00.000Z", "again")).toBe(false);
      expect(await store.getConnectionGrant(id)).toMatchObject({ revokedAt: "2026-01-01T01:00:00.000Z", endReason: "sandbox stopped" });
      expect((await store.openConnectionGrants(alice, "sbx_agent")).map((item) => item.id)).toEqual([other]);
      expect(await store.revokeConnectionGrant(`grt_${"0".repeat(24)}`, "2026-01-01T01:00:00.000Z", "x")).toBe(false);
    });

    test("usage", async () => {
      const store = await open();
      const entry = {
        at: "2026-01-02T10:00:00.000Z",
        userId: alice,
        sandboxId: "sbx_1" as string | null,
        provider: "p1",
        model: "m1",
        input: 100,
        output: 10,
        cacheRead: 1000,
        cacheWrite: 50,
        costUsd: 0.25,
      };
      await store.addUsage(entry);
      await store.addUsage({ ...entry, at: "2026-01-02T23:59:59.000Z" });
      await store.addUsage({ ...entry, at: "2026-01-03T00:00:00.000Z", sandboxId: null });
      await store.addUsage({ ...entry, at: "2026-01-01T00:00:00.000Z", model: "old" });
      await store.addUsage({ ...entry, userId: `other-${run}` });

      const { at: _at, userId: _userId, ...rest } = entry;
      expect(await store.sumUsage(alice, "2026-01-02")).toEqual([
        { ...rest, day: "2026-01-03", sandboxId: null, requests: 1 },
        { day: "2026-01-02", sandboxId: "sbx_1", provider: "p1", model: "m1", requests: 2, input: 200, output: 20, cacheRead: 2000, cacheWrite: 100, costUsd: 0.5 },
      ]);
      expect(await store.sumUsage(alice, "2026-01-04")).toEqual([]);
    });
  });
}

test("sqlite: a database of version 0.3 gets the new columns, and its rows have no credentials outside", async () => {
  const { Database } = await import("bun:sqlite");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const folder = mkdtempSync(join(tmpdir(), "sand-store-"));
  const path = join(folder, "old.db");
  try {
    const old = new Database(path);
    old.exec(
      "CREATE TABLE sandboxes (user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, name TEXT NOT NULL, backend TEXT NOT NULL, " +
        "location TEXT NOT NULL, endpoint TEXT, state TEXT NOT NULL, command TEXT, updated_at TEXT NOT NULL, cloud TEXT, identity TEXT, " +
        "PRIMARY KEY (user_id, sandbox_id));" +
        "INSERT INTO sandboxes VALUES ('u', 'sbx_old', 'old', 'azure', 'region', NULL, 'running', NULL, '2026-01-01T00:00:00.000Z', NULL, NULL);",
    );
    old.close();
    const store = new SqliteStore(path);
    expect((await store.getSandbox("u", "sbx_old"))?.credentialsOutside).toBe(false);
    const entry = (await store.getSandbox("u", "sbx_old"))!;
    await store.putSandbox({ ...entry, credentialsOutside: true });
    expect((await store.getSandbox("u", "sbx_old"))?.credentialsOutside).toBe(true);
    expect((await store.getSandbox("u", "sbx_old"))?.rules).toBeUndefined();
    await store.setSandboxRules("u", "sbx_old", { hash: "h", ref: "r", generation: 1, shape: "s" });
    expect((await store.getSandbox("u", "sbx_old"))?.rules?.hash).toBe("h");
    await store.close?.();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("db: a database of version 0.3 gets the new columns from the migration of the store over Db", async () => {
  const db = memoryDb();
  await db.write([
    {
      sql:
        "CREATE TABLE sandboxes (user_id TEXT NOT NULL, sandbox_id TEXT NOT NULL, name TEXT NOT NULL, backend TEXT NOT NULL, " +
        "location TEXT NOT NULL, endpoint TEXT, state TEXT NOT NULL, command TEXT, updated_at TEXT NOT NULL, cloud TEXT, identity TEXT, " +
        "PRIMARY KEY (user_id, sandbox_id))",
    },
    { sql: "INSERT INTO sandboxes VALUES ('u', 'sbx_old', 'old', 'azure', 'region', NULL, 'running', NULL, '2026-01-01T00:00:00.000Z', NULL, NULL)" },
    { sql: "CREATE TABLE usage (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id TEXT NOT NULL, sandbox_id TEXT, provider TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost_usd REAL NOT NULL)" },
  ]);
  const store = await openDbStore(db);
  const entry = (await store.getSandbox("u", "sbx_old"))!;
  expect(entry.credentialsOutside).toBe(false);
  expect(entry.createdAt).toBe("2026-01-01T00:00:00.000Z");
  await store.putSandbox({ ...entry, credentialsOutside: true });
  expect((await store.getSandbox("u", "sbx_old"))?.credentialsOutside).toBe(true);
  await store.addUsage({ at: "2026-01-02T00:00:00.000Z", userId: "u", sandboxId: null, provider: "p", model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0, via: "app", sessionId: "s" });
  expect(await store.sumUsage("u", "2026-01-01", { via: "app" })).toHaveLength(1);
  // A second start finds the columns and changes nothing.
  await openDbStore(db);
  expect((await store.getSandbox("u", "sbx_old"))?.credentialsOutside).toBe(true);
});
