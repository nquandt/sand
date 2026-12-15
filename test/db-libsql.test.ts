/**
 * The `Db` contract (sessions/db.ts) on each database of the store tests: a local SQLite memory database (SqliteDb) and,
 * with SAND_TEST_SQLITELESS_URL, the remote database over Hrana (LibsqlDb). Then the errors that mean "the database is
 * not there for a moment" (UnavailableError, HTTP 503), on real sockets, and the settings of the remote store
 * (serve.ts). No timers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { UnavailableError } from "@sand/handoff/handoff.ts";
import { LibsqlDb } from "../src/control/db-libsql.ts";
import { remoteStoreSettings } from "../src/control/serve.ts";
import type { Db } from "../src/control/sessions/db.ts";
import { dropAll, memoryDb, sqlitelessDb, sqlitelessUrl } from "./test-db.ts";

const kinds: { name: string; open: () => Promise<Db> }[] = [
  { name: "memory", open: async () => memoryDb() },
  ...(sqlitelessUrl
    ? [{
      name: "sqliteless",
      open: async () => {
        const db = sqlitelessDb();
        await dropAll(db);
        return db;
      },
    }]
    : []),
];

for (const kind of kinds) {
  describe(`Db: ${kind.name}`, () => {
    let db: Db;
    const count = async () => (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM items"))!.n;

    const setUp = async () => {
      db = await kind.open();
      await db.write([{ sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)" }]);
    };

    test("write: the rows of RETURNING and the count of changes, in one transaction", async () => {
      await setUp();
      const results = await db.write([
        { sql: "INSERT INTO items (id, name) VALUES (?, ?) RETURNING id", params: [1, "a"] },
        { sql: "INSERT INTO items (id, name) VALUES (?, ?)", params: [2, "b"] },
        { sql: "UPDATE items SET name = 'c'" },
      ]);
      expect(results.map((result) => result.changes)).toEqual([1, 1, 2]);
      expect(results[0]!.rows).toEqual([{ id: 1 }]);
      expect(await db.all("SELECT id, name FROM items ORDER BY id")).toEqual([{ id: 1, name: "c" }, { id: 2, name: "c" }]);
    });

    test("write: all or nothing; a failed statement undoes the ones before it", async () => {
      await setUp();
      await expect(db.write([
        { sql: "INSERT INTO items (id, name) VALUES (1, 'a')" },
        { sql: "INSERT INTO items (id, name) VALUES (1, 'again')" },
      ])).rejects.toThrow(/UNIQUE/);
      expect(await count()).toBe(0);
    });

    test("tx: a read sees the writes before it in the same transaction; the commit keeps them", async () => {
      await setUp();
      const seen = await db.tx(async (tx) => {
        await tx.run("INSERT INTO items (id, name) VALUES (?, ?)", 1, "a");
        await tx.run("INSERT INTO items (id, name) VALUES (?, ?)", 2, "b");
        return await tx.all<{ id: number; name: string }>("SELECT id, name FROM items ORDER BY id");
      });
      expect(seen).toEqual([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
      expect(await count()).toBe(2);
    });

    test("tx: a transaction with writes only commits them", async () => {
      await setUp();
      await db.tx(async (tx) => {
        await tx.run("INSERT INTO items (id, name) VALUES (1, 'a')");
        await tx.run("INSERT INTO items (id, name) VALUES (2, 'b')");
      });
      expect(await count()).toBe(2);
    });

    test("tx: a throw in the work rolls back the writes, also those that a read sent", async () => {
      await setUp();
      await expect(db.tx(async (tx) => {
        await tx.run("INSERT INTO items (id, name) VALUES (1, 'a')");
        expect((await tx.get<{ n: number }>("SELECT COUNT(*) AS n FROM items"))!.n).toBe(1);
        await tx.run("INSERT INTO items (id, name) VALUES (2, 'b')");
        throw new Error("stop");
      })).rejects.toThrow("stop");
      expect(await count()).toBe(0);
    });

    test("tx: a write that fails (at once, or deferred to the commit) rolls back the transaction", async () => {
      await setUp();
      await expect(db.tx(async (tx) => {
        await tx.run("INSERT INTO items (id, name) VALUES (1, 'a')");
        await tx.run("INSERT INTO items (id, name) VALUES (1, 'again')");
      })).rejects.toThrow(/UNIQUE/);
      expect(await count()).toBe(0);
      // The database takes the next transaction (no lock left behind).
      await db.tx(async (tx) => {
        await tx.run("INSERT INTO items (id, name) VALUES (3, 'c')");
      });
      expect(await count()).toBe(1);
    });

    test("run, exec and get outside a transaction", async () => {
      await setUp();
      await db.run("INSERT INTO items (id, name) VALUES (?, ?)", 7, "x");
      await db.exec("CREATE INDEX items_name ON items(name)");
      expect(await db.get("SELECT id FROM items WHERE name = ?", "x")).toEqual({ id: 7 });
      expect(await db.get("SELECT id FROM items WHERE name = ?", "none")).toBeNull();
    });
  });
}

describe("the remote database is not there: UnavailableError", () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  const expectUnavailable = async (db: LibsqlDb) => {
    const error = await db.all("SELECT 1").then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(UnavailableError);
    // A write as well: the commit path maps the same errors.
    const written = await db.write([{ sql: "SELECT 1" }]).then(() => null, (e: unknown) => e);
    expect(written).toBeInstanceOf(UnavailableError);
    await db.close();
  };

  test("a 503 of the ingress (a cold start or a restart)", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("starting", { status: 503 }) });
    stops.push(() => server.stop(true));
    await expectUnavailable(LibsqlDb.open({ url: `http://127.0.0.1:${server.port}/app/` }));
  });

  test("a refused connection (nothing listens)", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = server.port;
    await server.stop(true);
    await expectUnavailable(LibsqlDb.open({ url: `http://127.0.0.1:${port}/app/` }));
  });

  test("a connection closed with no answer", async () => {
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.terminate();
        },
      },
    });
    stops.push(() => listener.stop(true));
    await expectUnavailable(LibsqlDb.open({ url: `http://127.0.0.1:${listener.port}/app/` }));
  });

  test("an error of the SQL is not UnavailableError", async () => {
    // A minimal Hrana answer of version 3 that has an error for the statement: the server is there.
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/v3")) return new Response("");
        return Response.json({ baton: null, base_url: null, results: [{ type: "error", error: { message: "no such table: nope", code: "SQLITE_ERROR" } }, { type: "ok", response: { type: "close" } }] });
      },
    });
    stops.push(() => server.stop(true));
    const db = LibsqlDb.open({ url: `http://127.0.0.1:${server.port}/app/` });
    const error = await db.all("SELECT * FROM nope").then(() => null, (e: unknown) => e);
    expect(error).not.toBeInstanceOf(UnavailableError);
    expect(String(error)).toContain("no such table");
    await db.close();
  });
});

describe("the settings of the remote store (SAND_DB_URL)", () => {
  test("no URL: the file store", () => {
    expect(remoteStoreSettings({})).toBeNull();
  });

  test("a URL with its token; a loopback URL needs no token", () => {
    expect(remoteStoreSettings({ SAND_DB_URL: "https://db.example.test/app/", SAND_DB_TOKEN: "t" })).toEqual({ url: "https://db.example.test/app/", authToken: "t" });
    expect(remoteStoreSettings({ SAND_DB_URL: "http://localhost:7775/app/" })).toEqual({ url: "http://localhost:7775/app/" });
    expect(remoteStoreSettings({ SAND_DB_URL: "http://127.0.0.1:7775/app/" })).toEqual({ url: "http://127.0.0.1:7775/app/" });
  });

  test("the URL and a setting of the file store together: refused", () => {
    for (const name of ["SAND_DB", "SAND_REPLICA_ACCOUNT", "SAND_DB_ROLE", "SAND_DB_ACCEPT_BEHIND"]) {
      expect(() => remoteStoreSettings({ SAND_DB_URL: "https://db.example.test/app/", SAND_DB_TOKEN: "t", [name]: "x" })).toThrow(name);
    }
  });

  test("a token with no URL, a URL that is not HTTP(S) or has credentials, a remote URL with no token: refused", () => {
    expect(() => remoteStoreSettings({ SAND_DB_TOKEN: "t" })).toThrow("SAND_DB_TOKEN is set with no SAND_DB_URL");
    expect(() => remoteStoreSettings({ SAND_DB_URL: "libsql://db.example.test", SAND_DB_TOKEN: "t" })).toThrow("HTTP(S)");
    expect(() => remoteStoreSettings({ SAND_DB_URL: "file:/data/sand.db", SAND_DB_TOKEN: "t" })).toThrow("HTTP(S)");
    expect(() => remoteStoreSettings({ SAND_DB_URL: "https://user:pw@db.example.test/app/", SAND_DB_TOKEN: "t" })).toThrow("without credentials");
    expect(() => remoteStoreSettings({ SAND_DB_URL: "not a url" })).toThrow("HTTP(S)");
    expect(() => remoteStoreSettings({ SAND_DB_URL: "https://db.example.test/app/" })).toThrow("needs SAND_DB_TOKEN");
  });
});
