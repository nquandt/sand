import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkRepoSpec, checkRepoSpecs, cloneSteps, isSafeFolder, isSafeRef, MAX_CLONES, parseRepoOption, RepoSpecError } from "../src/contract/repo-spec.ts";

/** The repository spec of docs/repositories-design.md (slice R1): the checks, the Git commands, and the CLI text. */

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const bad = (value: unknown) => {
  try {
    checkRepoSpec(value, 3);
  } catch (error) {
    expect(error).toBeInstanceOf(RepoSpecError);
    return (error as Error).message;
  }
  throw new Error("the spec was accepted");
};

describe("checkRepoSpec", () => {
  test("a key, a URL (its credential dropped), and owner/name of an older caller", () => {
    expect(checkRepoSpec({ repo: "contoso/api" })).toEqual({ repo: "contoso/api" });
    expect(checkRepoSpec({ repo: "https://user:token@github.com/contoso/api.git" })).toEqual({ repo: "contoso/api" });
    expect(checkRepoSpec({ repo: "git@github.com:contoso/api.git" })).toEqual({ repo: "contoso/api" });
    expect(checkRepoSpec({ repo: "https://contoso@dev.azure.com/contoso/Big%20Project/_git/api" })).toEqual({ repo: "dev.azure.com/contoso/Big Project/api" });
    expect(checkRepoSpec({ repo: "dev.azure.com/contoso/p/r" })).toEqual({ repo: "dev.azure.com/contoso/p/r" });
    expect(checkRepoSpec({ repo: "gitlab.example.com/group/sub/name" })).toEqual({ repo: "gitlab.example.com/group/sub/name" });
  });

  test("repo: required, a key or a URL", () => {
    expect(bad({})).toBe("repos[3].repo must be a repository key or a Git URL");
    expect(bad({ repo: 7 })).toContain("repos[3].repo");
    expect(bad({ repo: "no-slash" })).toContain("is not a repository key");
    expect(bad({ repo: "a/.." })).toContain("is not a repository key");
    expect(bad({ repo: "file:///etc/passwd" })).toContain("is not a repository key");
    expect(bad({ repo: "C:/src/app" })).toContain("is not a repository key");
    expect(bad(null)).toContain("must be an object");
    expect(bad(["o/r"])).toContain("must be an object");
  });

  test("ref: a branch, a tag or a commit; baseBranch is its alias", () => {
    expect(checkRepoSpec({ repo: "o/r", ref: "release/2.4" }).ref).toBe("release/2.4");
    expect(checkRepoSpec({ repo: "o/r", ref: "v1.0.0" }).ref).toBe("v1.0.0");
    expect(checkRepoSpec({ repo: "o/r", ref: COMMIT.toUpperCase() }).ref).toBe(COMMIT);
    expect(checkRepoSpec({ repo: "o/r", ref: "a".repeat(64) }).ref).toBe("a".repeat(64));
    expect(checkRepoSpec({ repo: "o/r", baseBranch: "main" }).ref).toBe("main");
    expect(checkRepoSpec({ repo: "o/r", baseBranch: "main", ref: "main" }).ref).toBe("main");
    expect(bad({ repo: "o/r", baseBranch: "main", ref: "dev" })).toContain("different values");
    for (const ref of ["", "-b", "--upload-pack=x", "a..b", "a//b", "a/", "a.", ".hidden", "a/.b", "x.lock", "a b", "a@{1}", "a~1", "a^", "a:b", "a\\b", "é", "x".repeat(256)]) {
      expect(bad({ repo: "o/r", ref })).toContain("repos[3].ref");
    }
    expect(bad({ repo: "o/r", ref: 5 })).toBe("repos[3].ref must be a text");
  });

  test("depth: a whole number from 1 to 1000", () => {
    expect(checkRepoSpec({ repo: "o/r", depth: 1 }).depth).toBe(1);
    expect(checkRepoSpec({ repo: "o/r", depth: 1000 }).depth).toBe(1000);
    for (const depth of [0, -1, 1001, 1.5, "1", null, Number.NaN]) expect(bad({ repo: "o/r", depth })).toContain("repos[3].depth");
  });

  test("filter: only blob:none or tree:0", () => {
    expect(checkRepoSpec({ repo: "o/r", filter: "blob:none" }).filter).toBe("blob:none");
    expect(checkRepoSpec({ repo: "o/r", filter: "tree:0" }).filter).toBe("tree:0");
    for (const filter of ["blob:limit=1m", "sparse:oid=x", "", 1]) expect(bad({ repo: "o/r", filter })).toContain("repos[3].filter");
  });

  test("into: one safe folder name under /workspace", () => {
    expect(checkRepoSpec({ repo: "o/r", into: "api-v2" }).into).toBe("api-v2");
    expect(checkRepoSpec({ repo: "o/r", into: ".github" }).into).toBe(".github");
    for (const into of ["", ".", "..", "../x", "a/b", "/abs", "C:\\x", "\\\\server\\x", "-x", ".git", ".GIT", "a\nb", "x".repeat(101), 3]) {
      expect(bad({ repo: "o/r", into })).toContain("repos[3].into");
    }
    // The default folder is the last part of the key; an Azure DevOps name can have a space.
    expect(isSafeFolder("My Repo")).toBe(true);
    expect(isSafeFolder("My  Repo")).toBe(false);
    expect(bad({ repo: "o/-r" })).toContain('give "into"');
    expect(checkRepoSpec({ repo: "o/-r", into: "r" })).toEqual({ repo: "o/-r", into: "r" });
  });

  test("a field that the spec does not know is an error, not ignored", () => {
    expect(bad({ repo: "o/r", submodules: true })).toContain('"submodules"');
    expect(bad({ repo: "o/r", access: "read" })).toContain('"access"');
  });
});

describe("checkRepoSpecs", () => {
  test("the cap is 20", () => {
    expect(MAX_CLONES).toBe(20);
    expect(checkRepoSpecs(Array.from({ length: 20 }, (_, i) => ({ repo: `o/r${i}` })))).toHaveLength(20);
    expect(() => checkRepoSpecs(Array.from({ length: 21 }, (_, i) => ({ repo: `o/r${i}` })))).toThrow("20 repositories at most");
  });

  test("two items with one folder (any case, default or into) are refused", () => {
    expect(() => checkRepoSpecs([{ repo: "a/app" }, { repo: "b/App" }])).toThrow('folder name "app"');
    expect(() => checkRepoSpecs([{ repo: "a/app" }, { repo: "b/lib", into: "APP" }])).toThrow('folder name "app"');
    expect(checkRepoSpecs([{ repo: "a/app" }, { repo: "b/app", into: "app-b" }])).toHaveLength(2);
    expect(() => checkRepoSpecs("o/r")).toThrow('"repos" must be a list');
  });
});

describe("isSafeRef", () => {
  test("names that Git takes as one argument", () => {
    for (const ref of ["main", "release/2.4", "feature/x_y+z", "v1.0.0", "issue#12", "_tmp"]) expect(isSafeRef(ref)).toBe(true);
  });
});

describe("cloneSteps", () => {
  const url = "https://github.com/o/r.git";
  test("no ref", () => {
    expect(cloneSteps(url, { repo: "o/r" })).toEqual([["git", "clone", "--quiet", "--", url, "r"]]);
  });
  test("a branch or a tag, with depth, filter and into", () => {
    expect(cloneSteps(url, { repo: "o/r", ref: "release/2.4" })).toEqual([["git", "clone", "--quiet", "--branch", "release/2.4", "--", url, "r"]]);
    expect(cloneSteps(url, { repo: "o/r", ref: "v1.0", depth: 1, filter: "tree:0", into: "x" })).toEqual([
      ["git", "clone", "--quiet", "--depth=1", "--filter=tree:0", "--branch", "v1.0", "--", url, "x"],
    ]);
    expect(cloneSteps(url, { repo: "o/r", depth: 20, filter: "blob:none" })).toEqual([["git", "clone", "--quiet", "--depth=20", "--filter=blob:none", "--", url, "r"]]);
  });
  test("a commit: clone with no checkout, fetch the commit with the same depth, check it out detached", () => {
    expect(cloneSteps(url, { repo: "o/r", ref: COMMIT })).toEqual([
      ["git", "clone", "--quiet", "--no-checkout", "--", url, "r"],
      ["git", "-C", "r", "fetch", "--quiet", "origin", COMMIT],
      ["git", "-C", "r", "checkout", "--quiet", "--detach", COMMIT],
    ]);
    expect(cloneSteps(url, { repo: "o/r", ref: COMMIT, depth: 1, filter: "blob:none", into: "pin" })).toEqual([
      ["git", "clone", "--quiet", "--no-checkout", "--depth=1", "--filter=blob:none", "--", url, "pin"],
      ["git", "-C", "pin", "fetch", "--quiet", "--depth=1", "origin", COMMIT],
      ["git", "-C", "pin", "checkout", "--quiet", "--detach", COMMIT],
    ]);
  });
  test("an Azure DevOps key: the folder is the repository name", () => {
    const ado = "https://dev.azure.com/Contoso/Big%20Project/_git/My%20Repo";
    expect(cloneSteps(ado, { repo: "dev.azure.com/contoso/Big Project/My Repo" })).toEqual([["git", "clone", "--quiet", "--", ado, "My Repo"]]);
  });
});

describe("parseRepoOption (sand new --repo <key|URL>[@ref])", () => {
  test("a ref after the last @", () => {
    expect(parseRepoOption("contoso/api")).toEqual({ repo: "contoso/api" });
    expect(parseRepoOption("contoso/api@release/2.4")).toEqual({ repo: "contoso/api", ref: "release/2.4" });
    expect(parseRepoOption(`contoso/api@${COMMIT}`)).toEqual({ repo: "contoso/api", ref: COMMIT });
    expect(parseRepoOption("https://github.com/contoso/api.git@v1.0")).toEqual({ repo: "https://github.com/contoso/api.git", ref: "v1.0" });
    expect(parseRepoOption("dev.azure.com/contoso/p/r@main")).toEqual({ repo: "dev.azure.com/contoso/p/r", ref: "main" });
  });
  test("an @ of a user name in an address is not a ref", () => {
    expect(parseRepoOption("git@github.com:contoso/api.git")).toEqual({ repo: "git@github.com:contoso/api.git" });
    expect(parseRepoOption("https://contoso@dev.azure.com/contoso/p/_git/r")).toEqual({ repo: "https://contoso@dev.azure.com/contoso/p/_git/r" });
    expect(parseRepoOption("https://contoso@dev.azure.com/contoso/p/_git/r@dev")).toEqual({ repo: "https://contoso@dev.azure.com/contoso/p/_git/r", ref: "dev" });
    expect(parseRepoOption("git@github.com:contoso/api.git@v2")).toEqual({ repo: "git@github.com:contoso/api.git", ref: "v2" });
  });
  test("a text after @ that is not a ref stays in the address (the spec check refuses it)", () => {
    expect(parseRepoOption("contoso/api@a..b")).toEqual({ repo: "contoso/api@a..b" });
  });
});

describe("the Git commands with the real git (a local repository, no network)", () => {
  let dir: string;
  let origin: string;
  let tagCommit: string;
  let firstCommit: string;
  let releaseCommit: string;
  /**
   * The checks read the files of the clone, not "git rev-parse" (a process for each check). A clone has a few
   * processes (upload-pack through sh, pack-objects, unpack): on a busy Windows computer about 1 s each.
   */
  const head = (repo: string) => readFileSync(join(repo, ".git", "HEAD"), "utf8").trim();
  const shallow = (repo: string) => readFileSync(join(repo, ".git", "shallow"), "utf8").trim().split(/\r?\n/);
  // No automatic maintenance: a fetch starts "git maintenance run --auto" in the background, a process more.
  const env = {
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0",
  };
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  };
  const run = (workspace: string, steps: string[][]) => {
    for (const step of steps) git(workspace, ...step.slice(1));
  };

  /**
   * The origin, with three Git processes (a process for each commit, tag and checkout did not end in 5 s on a busy
   * computer): main is one, two (tag v1), four; the branch release/2.4 is two, three. The commits have no files.
   */
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sand-repo-spec-"));
    const bare = join(dir, "origin.git");
    git(dir, "init", "--quiet", "--bare", "-b", "main", bare);
    const commit = (ref: string, mark: number, message: string, from?: number) =>
      [`commit ${ref}`, `mark :${mark}`, "committer t <t@example.test> 0 +0000", `data ${message.length}`, message, ...(from ? [`from :${from}`] : [])];
    const stream = [
      ...commit("refs/heads/main", 1, "one"),
      ...commit("refs/heads/main", 2, "two", 1),
      "reset refs/tags/v1", "from :2",
      ...commit("refs/heads/release/2.4", 3, "three", 2),
      ...commit("refs/heads/main", 4, "four", 2),
    ].join("\n");
    const imported = Bun.spawnSync(["git", "fast-import", "--quiet"], { cwd: bare, stdin: new TextEncoder().encode(`${stream}\n`), env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
    if (imported.exitCode !== 0) throw new Error(`git fast-import: ${imported.stderr.toString()}`);
    [tagCommit, firstCommit, releaseCommit] = git(bare, "rev-parse", "v1", "main~2", "release/2.4").split("\n") as [string, string, string];
    // A file URL: the local transport would ignore --depth and --filter.
    origin = pathToFileURL(bare).href;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("a branch with depth 1", () => {
    const workspace = mkdtempSync(join(dir, "ws-"));
    run(workspace, cloneSteps(origin, { repo: "o/app", ref: "release/2.4", depth: 1 }));
    // Depth 1: the tip is the only commit, and it is shallow.
    expect(shallow(join(workspace, "app"))).toEqual([releaseCommit]);
    expect(head(join(workspace, "app"))).toBe("ref: refs/heads/release/2.4");
  });

  test("a tag, into a named folder, partial clone", () => {
    const workspace = mkdtempSync(join(dir, "ws-"));
    run(workspace, cloneSteps(origin, { repo: "o/app", ref: "v1", filter: "blob:none", into: "pinned" }));
    expect(head(join(workspace, "pinned"))).toBe(tagCommit);
    expect(readFileSync(join(workspace, "pinned", ".git", "config"), "utf8")).toMatch(/\bpartialclonefilter = blob:none\b/);
  });

  // The three steps of a commit in two tests on one folder: one test with them all (about twelve programs) did not end
  // in 5 s on a busy Windows computer.
  let commitWorkspace = "";
  test("a commit that is not a branch tip, shallow: the clone with no checkout", () => {
    commitWorkspace = mkdtempSync(join(dir, "ws-"));
    const steps = cloneSteps(origin, { repo: "o/app", ref: firstCommit, depth: 1 });
    expect(steps.length).toBe(3);
    run(commitWorkspace, steps.slice(0, 1));
    expect(head(join(commitWorkspace, "app"))).toBe("ref: refs/heads/main");
  });

  test("a commit that is not a branch tip, shallow: the fetch of the commit and the checkout", () => {
    run(commitWorkspace, cloneSteps(origin, { repo: "o/app", ref: firstCommit, depth: 1 }).slice(1));
    // A detached HEAD at the commit.
    expect(head(join(commitWorkspace, "app"))).toBe(firstCommit);
  });

  test("a folder that is there and not empty is not changed", () => {
    const workspace = mkdtempSync(join(dir, "ws-"));
    run(workspace, cloneSteps(origin, { repo: "o/app" }));
    expect(() => run(workspace, cloneSteps(origin, { repo: "o/app", ref: "v1" }))).toThrow("already exists");
    expect(head(join(workspace, "app"))).toBe("ref: refs/heads/main");
  });
});
