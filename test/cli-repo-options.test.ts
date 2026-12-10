import { describe, expect, test } from "bun:test";
import { cloneTargets, repoOptions } from "../src/cli/repo-options.ts";
import type { RepositoryCheck } from "../src/contract/repo-spec.ts";
import { SandError } from "../src/contract/types.ts";

/** `sand new --repo <key-or-URL>[@<ref>] [--depth <n>]` (docs/repositories-design.md, slice R2). */

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const fails = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SandError);
    return (error as Error).message;
  }
  throw new Error("no error");
};

describe("repoOptions", () => {
  test("no --repo: no spec", () => {
    expect(repoOptions(undefined, undefined)).toEqual([]);
  });

  test("key@ref, URL@ref, a commit, and --depth for each", () => {
    expect(repoOptions(["contoso/api@release/2.4", "https://user:tok@github.com/contoso/web.git", `contoso/lib@${COMMIT}`], "1")).toEqual([
      { repo: "contoso/api", ref: "release/2.4", depth: 1 },
      { repo: "contoso/web", depth: 1 },
      { repo: "contoso/lib", ref: COMMIT, depth: 1 },
    ]);
    expect(repoOptions(["dev.azure.com/contoso/Platform/api@main"], undefined)).toEqual([{ repo: "dev.azure.com/contoso/Platform/api", ref: "main" }]);
    expect(repoOptions(["git@github.com:contoso/api.git"], undefined)).toEqual([{ repo: "contoso/api" }]);
  });

  test("--depth: a whole number from 1 to 1000, and only with --repo", () => {
    expect(fails(() => repoOptions(undefined, "1"))).toBe("--depth needs --repo");
    for (const depth of ["0", "1001", "-1", "1.5", "x", ""]) expect(fails(() => repoOptions(["o/r"], depth))).toContain("--depth must be");
  });

  test("a bad item names the option", () => {
    expect(fails(() => repoOptions(["not-a-key"], undefined))).toBe("--repo not-a-key: repo is not a repository key (owner/name, <host>/<path>) or a supported Git URL");
    expect(fails(() => repoOptions(["a/app", "b/app"], undefined))).toBe('two repositories have the folder name "app"');
    expect(fails(() => repoOptions(Array.from({ length: 21 }, (_, i) => `o/r${i}`), undefined))).toContain("20 repositories at most");
  });

  test("a clone cannot take the folder of a --from checkout", () => {
    expect(fails(() => repoOptions(["contoso/App"], undefined, ["app"]))).toBe('--repo contoso/App and a --from path have the folder name "App"');
  });
});

describe("cloneTargets", () => {
  const answer = (repo: string, extra: Partial<RepositoryCheck> = {}): RepositoryCheck => ({
    repo, host: "github.com", login: "ok", reachable: true, defaultBranch: "main", cloneUrl: `https://github.com/${repo}.git`, ...extra,
  });

  test("each spec gets the clone address of the control plane", async () => {
    const asked: string[] = [];
    const targets = await cloneTargets([{ repo: "o/a", ref: "v1" }, { repo: "dev.azure.com/contoso/p/r" }], async (repo) => {
      asked.push(repo);
      return repo.startsWith("dev.azure.com")
        ? answer(repo, { host: "dev.azure.com", cloneUrl: "https://dev.azure.com/Contoso/p/_git/r" })
        : answer(repo);
    });
    expect(asked).toEqual(["o/a", "dev.azure.com/contoso/p/r"]);
    expect(targets).toEqual([
      { spec: { repo: "o/a", ref: "v1" }, url: "https://github.com/o/a.git" },
      { spec: { repo: "dev.azure.com/contoso/p/r" }, url: "https://dev.azure.com/Contoso/p/_git/r" },
    ]);
  });

  test("no host, no login, no access: an error before the sandbox exists", async () => {
    await expect(cloneTargets([{ repo: "gitlab.com/g/r" }], async (repo) => answer(repo, { host: null, cloneUrl: null }))).rejects.toThrow("no Git host of the control plane serves gitlab.com/g/r");
    await expect(cloneTargets([{ repo: "o/r" }], async (repo) => answer(repo, { login: "missing", reachable: false }))).rejects.toThrow("Run: sand login github");
    await expect(cloneTargets([{ repo: "dev.azure.com/c/p/r" }], async (repo) => answer(repo, { host: "dev.azure.com", login: "missing", reachable: false }))).rejects.toThrow("Run: sand login azure-devops");
    await expect(cloneTargets([{ repo: "o/r" }], async (repo) => answer(repo, { reachable: false }))).rejects.toThrow("o/r is not reachable with your github.com login");
  });
});
