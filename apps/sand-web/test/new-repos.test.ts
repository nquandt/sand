import { describe, expect, test } from "bun:test";
import { checkState, needsCheck, outsideList, repoBindings, reposReady } from "../src/lib/new-repos.ts";

/** The repositories of a new cloud sandbox in /new: a ref for each, and the check of a typed key or URL. */

const answer = (extra: Partial<Parameters<typeof checkState>[0]> = {}) => ({
  repo: "o/r", host: "github.com", login: "ok" as const, reachable: true, defaultBranch: "main", ...extra,
});

describe("/new repositories", () => {
  test("a repository of the list needs no check; a typed key or URL does", () => {
    expect(needsCheck("Org/App", ["org/app"])).toBe(false);
    expect(needsCheck("https://github.com/org/app.git", ["org/app"])).toBe(true);
    expect(needsCheck("dev.azure.com/contoso/p/r", [])).toBe(true);
  });

  test("the state of a check", () => {
    expect(checkState(answer())).toEqual({ state: "ok", defaultBranch: "main" });
    expect(checkState(answer({ host: "dev.azure.com", repo: "dev.azure.com/c/p/r", defaultBranch: "develop" }))).toEqual({ state: "ok", defaultBranch: "develop" });
    expect(checkState(answer({ host: null, login: "missing", reachable: false }))).toEqual({ state: "bad", message: "No Git host of this control plane serves this repository." });
    expect(checkState(answer({ host: "dev.azure.com", login: "missing", reachable: false }))).toEqual({ state: "bad", message: "Sign in to Azure DevOps under Settings to clone from dev.azure.com." });
    expect(checkState(answer({ login: "missing", reachable: false })).state).toBe("bad");
    expect(checkState(answer({ reachable: false }))).toEqual({ state: "bad", message: "Your github.com login cannot read this repository, or it does not exist." });
  });

  test("the start waits for each typed repository to be reachable", () => {
    const listed = ["org/app"];
    expect(reposReady([], listed, {})).toBe(true);
    expect(reposReady(["org/app"], listed, {})).toBe(true);
    expect(reposReady(["org/app", "x/y"], listed, {})).toBe(false);
    expect(reposReady(["x/y"], listed, { "x/y": { state: "checking" } })).toBe(false);
    expect(reposReady(["x/y"], listed, { "x/y": { state: "bad", message: "no" } })).toBe(false);
    expect(reposReady(["x/y"], listed, { "x/y": { state: "ok", defaultBranch: null } })).toBe(true);
  });

  test("the repos of the create call have the typed ref, trimmed; no ref: the default branch", () => {
    expect(repoBindings(["org/app", "x/y", "z/w"], { "org/app": " release/2.4 ", "x/y": "  " })).toEqual([
      { repo: "org/app", ref: "release/2.4" }, { repo: "x/y" }, { repo: "z/w" },
    ]);
  });
  test("the repository list of the deployment: deny refuses; ask says the selection gives access (Q4)", () => {
    expect(checkState(answer({ list: { read: false, write: false, outside: "deny" } }))).toEqual({
      state: "bad", message: "This repository is not on the repository list of this deployment. An operator can add it.",
    });
    expect(checkState(answer({ list: { read: false, write: false } }))).toMatchObject({ state: "bad" });
    expect(checkState(answer({ list: { read: false, write: false, outside: "ask" } }))).toEqual({ state: "ok", defaultBranch: "main", outsideList: true });
    expect(checkState(answer({ list: { read: true, write: false, outside: "ask" } }))).toEqual({ state: "ok", defaultBranch: "main" });
    const checks = { "contoso/typed": { state: "ok" as const, defaultBranch: "main", outsideList: true as const } };
    expect(outsideList("contoso/typed", [], [], checks)).toBe(true);
    expect(outsideList("Org/Other", ["org/other"], ["org/other"], {})).toBe(true);
    expect(outsideList("org/app", ["org/app"], ["org/other"], {})).toBe(false);
  });
});
