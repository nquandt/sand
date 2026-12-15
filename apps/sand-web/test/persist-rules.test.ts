// What the IndexedDB cache keeps: the filter of data/persist-rules.ts, with a real QueryClient and `dehydrate`.
import { expect, test } from "bun:test";
import { dehydrate, QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@sand/ui-session/lib/query-keys.ts";
import { cacheBuster, MAX_AGE_MS, PERSISTED_ROOTS, shouldPersistQuery, userOfToken } from "../src/data/persist-rules.ts";

const success = (queryKey: readonly unknown[]) => ({ queryKey, state: { status: "success" as const } });

test("the lists, the sessions and the settings that hold no secret are kept", () => {
  for (const key of [queryKeys.sessions(), queryKeys.session("s1"), queryKeys.sandboxes(), queryKeys.backends(), queryKeys.models("omp"),
    queryKeys.account(), queryKeys.computers(), queryKeys.services(), queryKeys.release()]) {
    expect(shouldPersistQuery(success(key))).toBe(true);
  }
});

test("the logins, the notifications, the users, the search, the checks and the activity are not kept", () => {
  for (const key of [queryKeys.logins(), queryKeys.notify(), queryKeys.users(), queryKeys.search("abc"), queryKeys.repositoryCheck("o/r"),
    queryKeys.activity("sbx_1")]) {
    expect(shouldPersistQuery(success(key))).toBe(false);
  }
  expect(PERSISTED_ROOTS.has("logins")).toBe(false);
});

test("a query that failed or did not load is not kept, nor a key with no known root", () => {
  expect(shouldPersistQuery({ queryKey: queryKeys.sessions(), state: { status: "error" } })).toBe(false);
  expect(shouldPersistQuery({ queryKey: queryKeys.sessions(), state: { status: "pending" } })).toBe(false);
  expect(shouldPersistQuery(success(["token"]))).toBe(false);
  expect(shouldPersistQuery(success([{ root: "sessions" }]))).toBe(false);
});

test("dehydrate with the filter leaves out the login data and every mutation", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false }, mutations: { gcTime: Infinity } } });
  client.setQueryData(queryKeys.sessions(), [{ id: "s1" }]);
  client.setQueryData(queryKeys.logins(), [{ provider: "github", status: "ok" }]);
  client.setQueryData(queryKeys.notify(), { configured: true });
  await client.getMutationCache().build(client, { mutationKey: ["start-login"], mutationFn: async () => ({ ticket: "secret-ticket" }) }).execute(undefined);
  const state = dehydrate(client, { shouldDehydrateQuery: shouldPersistQuery, shouldDehydrateMutation: () => false });
  expect(state.queries.map((q) => q.queryKey)).toEqual([queryKeys.sessions()]);
  expect(state.mutations).toEqual([]);
  expect(JSON.stringify(state)).not.toContain("secret-ticket");
});

test("the buster names the app version and the person; the cache lives 24 hours", () => {
  expect(cacheBuster("0.41.0", "user-1")).toBe("0.41.0:user-1");
  expect(cacheBuster("0.41.0", "user-1")).not.toBe(cacheBuster("0.41.0", "user-2"));
  expect(MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
});

test("the person of a token is its oid, else its sub; the token itself is not used", () => {
  const jwt = (claims: object) => `x.${btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.y`;
  expect(userOfToken(jwt({ oid: "o-1", sub: "s-1" }))).toBe("o-1");
  expect(userOfToken(jwt({ sub: "s-1" }))).toBe("s-1");
  expect(userOfToken(jwt({}))).toBe("local");
  expect(userOfToken("not-a-jwt")).toBe("local");
  expect(userOfToken("x.%%%.y")).toBe("local");
  expect(userOfToken(null)).toBe("anonymous");
});
