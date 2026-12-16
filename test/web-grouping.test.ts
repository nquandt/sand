import { expect, test } from "bun:test";
import { extraRepos, groupSessions, NO_REPO, repoKey, repoName } from "@sand/ui-session/lib/grouping.ts";
import type { SessionSummary } from "@sand/client-core/types.ts";

let n = 0;
const mk = (o: Partial<SessionSummary> & { updatedAt: number }): SessionSummary => ({
  id: `s${++n}`, title: "t", project: { id: "p1", name: "P1", kind: "personal" }, repos: ["a"], harness: "h", harnessLabel: "H",
  backend: { id: "b", kind: "docker", label: "l" } as SessionSummary["backend"], mode: "chat", status: "idle", attention: "none",
  unread: false, createdAt: 0, capabilities: [], config: {} as SessionSummary["config"], ...o,
});

test("groups by the first repository, the newest group first, no repository last", () => {
  const { groups } = groupSessions([
    mk({ id: "x1", repos: [], updatedAt: 900 }), mk({ id: "x2", repos: ["a", "b"], updatedAt: 100 }),
    mk({ id: "x3", repos: ["b"], updatedAt: 500 }),
  ], "repo");
  expect(groups.map((g) => g.key)).toEqual(["b", "a", NO_REPO]);
  expect(groups[2]!.label).toBe("No repository");
  // A multi-repo session shows once, under its first repo.
  expect(groups.flatMap((g) => g.sessions).map((s) => s.id).sort()).toEqual(["x1", "x2", "x3"]);
  expect(extraRepos(mk({ repos: ["a", "b", "c"], updatedAt: 0 }))).toEqual(["b", "c"]);
});

test("one group for each repository, also with another casing; the label is the name, the detail the URL", () => {
  const a = "dev.azure.com/ExampleOrg/Example/_git/condenser-web-pwa";
  const { groups } = groupSessions([
    mk({ id: "y1", repos: [a], updatedAt: 300 }),
    mk({ id: "y2", repos: ["https://dev.azure.com/exampleorg/example/_git/Condenser-Web-PWA"], updatedAt: 200 }),
    mk({ id: "y3", repos: ["github.com/o/r.git"], updatedAt: 100 }),
  ], "repo");
  expect(groups.map((g) => [g.label, g.detail, g.sessions.map((s) => s.id)])).toEqual([
    ["condenser-web-pwa", a, ["y1", "y2"]],
    ["r", "github.com/o/r.git", ["y3"]],
  ]);
  expect(repoKey("git@github.com:O/R.git/")).toBe("github.com:o/r");
  expect(repoName("git@github.com:o/r.git")).toBe("r");
  expect(repoName("r")).toBe("r");
});

test("waiting sessions come first in a group, and count", () => {
  const { groups } = groupSessions([
    mk({ id: "new", updatedAt: 300 }), mk({ id: "wait", attention: "approval", updatedAt: 100 }), mk({ id: "mid", updatedAt: 200 }),
  ], "repo");
  expect(groups[0]!.sessions.map((s) => s.id)).toEqual(["wait", "new", "mid"]);
  expect(groups[0]!.waiting).toBe(1);
});

test("ended sessions leave the groups, and a group of only ended sessions does not show", () => {
  const { groups, ended } = groupSessions([
    mk({ id: "e1", repos: ["z"], status: "archived", updatedAt: 50, archivedAt: 60 }), mk({ id: "l1", updatedAt: 10 }),
  ], "repo");
  expect(groups.map((g) => g.key)).toEqual(["a"]);
  expect(ended.map((s) => s.id)).toEqual(["e1"]);
});

test("groups by project with the project name", () => {
  const { groups } = groupSessions([
    mk({ project: { id: "p2", name: "Two", kind: "shared" }, updatedAt: 5 }), mk({ updatedAt: 9 }),
  ], "project");
  expect(groups.map((g) => [g.key, g.label])).toEqual([["p1", "P1"], ["p2", "Two"]]);
});

test("the group order follows the newest non-ended session", () => {
  const { groups } = groupSessions([
    mk({ repos: ["old"], updatedAt: 10 }), mk({ repos: ["new"], updatedAt: 99 }), mk({ repos: ["old"], status: "archived", updatedAt: 500 }),
  ], "repo");
  expect(groups.map((g) => g.key)).toEqual(["new", "old"]);
});

import { isUnnamedGroup, groupDots, groupSummary, tileIndex, tileLetter, toneOf } from "@sand/ui-session/lib/grouping.ts";
import { groupOf } from "@sand/ui-session/lib/status-groups.ts";

test("tones, dots and summary of a card", () => {
  const l = [
    mk({ attention: "approval", updatedAt: 1 }), mk({ attention: "input", updatedAt: 1 }), mk({ status: "running", updatedAt: 1 }),
    mk({ status: "failed", attention: "error", updatedAt: 1 }), mk({ attention: "review", updatedAt: 1 }), mk({ updatedAt: 1 }),
    mk({ status: "archived", updatedAt: 1 }),
  ];
  expect(l.map(toneOf)).toEqual(["warn", "warn", "ok", "danger", "info", "muted", "muted"]);
  expect(groupSummary(l)).toBe("2 need you \u00b7 1 failed \u00b7 1 running \u00b7 1 to review \u00b7 1 idle");
  expect(groupSummary([])).toBe("");
  expect(groupDots(l)).toEqual({ tones: ["warn", "warn", "ok", "danger", "info", "muted"], more: 0 });
  const many = Array.from({ length: 11 }, () => mk({ updatedAt: 1 }));
  expect(groupDots(many)).toEqual({ tones: Array(8).fill("muted"), more: 3 });
});

test("tile letter and color are stable", () => {
  expect(tileLetter("sand")).toBe("S");
  expect(tileLetter("")).toBe("?");
  expect(tileIndex("sand")).toBe(tileIndex("sand"));
  expect(tileIndex("sand")).toBeLessThan(8);
});

test("a group without a name gets an icon tile", () => {
  expect(isUnnamedGroup(NO_REPO, "No repository")).toBe(true);
  expect(isUnnamedGroup("p1", "  ")).toBe(true);
  expect(isUnnamedGroup("a/b", "a/b")).toBe(false);
});

test("a failed session with no attention is waiting, danger, and counted as failed", () => {
  const f = mk({ status: "failed", attention: "none", updatedAt: 1 });
  expect(groupOf(f)).toBe("waiting");
  expect(toneOf(f)).toBe("danger");
  expect(groupSummary([f])).toBe("1 failed");
  expect(groupSessions([f, mk({ updatedAt: 0 })], "repo").groups[0]!.waiting).toBe(1);
});
