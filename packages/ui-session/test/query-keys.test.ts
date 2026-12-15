import { expect, test } from "bun:test";
import { queryKeys, sessionListKey, type QueryRoot } from "../src/lib/query-keys.ts";

test("a session list key has each field, thus two equal filters give one key", () => {
  expect(queryKeys.sessions()).toEqual(["sessions", { backend: null, project: null, archived: false, labels: [] }]);
  expect(queryKeys.sessions({})).toEqual(queryKeys.sessions({ backend: "", project: undefined, archived: false }));
  expect(queryKeys.sessions({ archived: true })[1].archived).toBe(true);
});

test("the labels of a list key are sorted key=value texts", () => {
  const a = sessionListKey({ labels: { team: "core", env: "dev" } });
  const b = sessionListKey({ labels: { env: "dev", team: "core" } });
  expect(a.labels).toEqual(["env=dev", "team=core"]);
  expect(a).toEqual(b);
});

test("each list key starts with the root of all lists, thus one invalidate reaches every filter", () => {
  const root = queryKeys.sessionLists();
  for (const key of [queryKeys.sessions(), queryKeys.sessions({ backend: "docker", archived: true })]) expect(key.slice(0, root.length)).toEqual([...root]);
  expect(queryKeys.session("s1")).toEqual(["session", "s1"]);
  expect(queryKeys.session("s1").slice(0, 1)).toEqual([...queryKeys.sessionSnapshots()]);
});

test("the search and the repository check keys use the trimmed text", () => {
  expect(queryKeys.search("  fix bug ")).toEqual(["search", "fix bug"]);
  expect(queryKeys.repositoryCheck(" o/r ")).toEqual(["repository-check", "o/r"]);
});

test("the keys of a resource with a parameter keep the parameter", () => {
  expect(queryKeys.models("omp")).toEqual(["models", "omp"]);
  expect(queryKeys.activity("sbx_1")).toEqual(["activity", "sbx_1"]);
});

test("each resource has its own root", () => {
  const roots = Object.values(queryKeys).map((build) => (build as (arg: string) => readonly unknown[])("x")[0] as QueryRoot);
  const own = roots.filter((root) => root !== "sessions" && root !== "session");
  expect(new Set(own).size).toBe(own.length);
});
