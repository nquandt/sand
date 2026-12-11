import { describe, expect, test } from "bun:test";
import { GitAccessStore } from "../src/control/git-access.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore, type ConnectionGrant } from "../src/control/store.ts";

/**
 * Records made in the same millisecond keep their insert order (`rowid`), never the order of their random IDs. Each
 * case has one frozen time, and IDs that are not in insert order: the old tie-break (`id`) fails every time, and the
 * insert order passes every time.
 */
const A = "id-alice";
const AT = "2026-12-11T10:00:00.000Z";

/** Make records until the IDs, in insert order, are not sorted: then a sort by ID differs from the insert order. */
async function untilUnsorted(make: () => Promise<string>): Promise<string[]> {
  const ids = [await make(), await make()];
  while (ids.every((id, i) => i === 0 || ids[i - 1]! < id)) ids.push(await make());
  return ids;
}

describe("created_at ties go to the insert order", () => {
  test("the live Git grants and the open connection grants", async () => {
    // The live Git grants of a person: oldest first.
    const sessions = await sqliteSessionStore();
    const approvals = new GitAccessStore(sessions.db, () => new Date(AT), async () => {});
    let n = 0;
    const grants = await untilUnsorted(async () =>
      (await approvals.grantFor({ userId: A, sandboxId: "sbx-1", key: `contoso/tool-${n++}`, access: "read", via: "create", by: A, actor: `user:${A}` }))!.id);
    expect((await approvals.grants(A)).map((grant) => grant.id)).toEqual(grants);
    expect((await approvals.grants(A, "sbx-1")).map((grant) => grant.id)).toEqual(grants);

    // The open connection grants: oldest first. The IDs go down, the insert order goes up.
    const store = new SqliteStore();
    const ids = ["grt_ffffffffffffffffffffffff", "grt_888888888888888888888888", "grt_000000000000000000000000"];
    for (const id of ids) {
      const grant: ConnectionGrant = {
        id, userId: A, kind: "connect", source: { sandboxId: "sbx-1", port: 8080 }, audience: { kind: "sandbox", id: "sbx-2" },
        sourceEndpoint: null, audienceEndpoint: null, createdAt: AT, expiresAt: null, revokedAt: null, endReason: null,
      };
      await store.putConnectionGrant(grant);
    }
    expect((await store.openConnectionGrants()).map((grant) => grant.id)).toEqual(ids);
    expect((await store.openConnectionGrants(A)).map((grant) => grant.id)).toEqual(ids);
    expect((await store.openConnectionGrants(A, "sbx-1")).map((grant) => grant.id)).toEqual(ids);
  });
});
