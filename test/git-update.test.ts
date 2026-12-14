import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fastForward } from "../src/client/git-update.ts";
import { SandError } from "../src/contract/types.ts";

// `sand update` from a Git checkout, with real git programs: a bare origin and a checkout.
const root = mkdtempSync(join(tmpdir(), "sand-update-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// No automatic maintenance: else each fetch and merge starts one more Git process (git maintenance run --auto --detach).
// fastForward runs Git with the environment of this process, thus the settings go there too (and back after the file).
const QUIET_GIT = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0" };
const saved = Object.fromEntries(Object.keys(QUIET_GIT).map((key) => [key, process.env[key]]));
afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const env = { ...process.env, ...QUIET_GIT, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
const run = async (argv: string[]) => (await Bun.spawn(argv, { env, stdout: "ignore", stderr: "ignore" }).exited);

/**
 * A commit on main of a bare repository, with one Git process (fast-import): `files` are the changed files. A test with
 * a Git process for each step (clone, add, commit, push) did not end in 5 s on a busy computer.
 */
function commit(bare: string, files: Record<string, string>, message: string, first = false): void {
  const encoder = new TextEncoder();
  const lines = ["commit refs/heads/main", "committer t <t@t> 0 +0000", `data ${encoder.encode(message).length}`, message];
  if (!first) lines.push("from refs/heads/main^0");
  for (const [path, text] of Object.entries(files)) lines.push(`M 100644 inline ${path}`, `data ${encoder.encode(text).length}`, text);
  const result = Bun.spawnSync(["git", "-C", bare, "fast-import", "--quiet"], { env, stdin: encoder.encode(`${lines.join("\n")}\n`) });
  if (result.exitCode !== 0) throw new Error(`git fast-import: ${result.stderr.toString()}`);
}

/**
 * The origin with the files a.txt and b.txt and the checkout of the user, made one time. Each test gets a copy of the
 * folder (no Git process); the remote of the checkout is a relative path, thus the copy works.
 */
const template = join(root, "template");
beforeAll(() => {
  Object.assign(process.env, QUIET_GIT);
  Bun.spawnSync(["git", "init", "--bare", "-b", "main", join(template, "origin.git")], { env });
  commit(join(template, "origin.git"), { "a.txt": "a1\n", "b.txt": "b1\n" }, "first", true);
  Bun.spawnSync(["git", "clone", join(template, "origin.git"), join(template, "checkout")], { env });
  git(join(template, "checkout"), "remote", "set-url", "origin", "../origin.git");
});

let counter = 0;
let checkout = "";
let origin = "";

beforeEach(() => {
  const dir = join(root, String(counter++));
  cpSync(template, dir, { recursive: true });
  checkout = join(dir, "checkout");
  origin = join(dir, "origin.git");
});

/** A commit that changes `file`, on main of the origin (another person pushed it). */
function push(file: string, text: string): void {
  commit(origin, { [file]: text }, `change ${file}`);
}

describe("fastForward", () => {
  test("a clean checkout moves to the new commit", async () => {
    push("a.txt", "a2\n");
    await fastForward(checkout, "1.0.0", run);
    expect(readFileSync(join(checkout, "a.txt"), "utf8")).toBe("a2\n");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(git(origin, "rev-parse", "main"));
  });

  test("a dirty file that the new commits do not change does not block the update", async () => {
    push("a.txt", "a2\n");
    writeFileSync(join(checkout, "b.txt"), "my change\n");
    writeFileSync(join(checkout, "new.txt"), "untracked\n");
    // Also with pull.rebase=true in the Git config, which refuses a pull with unstaged changes.
    git(checkout, "config", "pull.rebase", "true");
    await fastForward(checkout, "1.0.0", run);
    expect(readFileSync(join(checkout, "a.txt"), "utf8")).toBe("a2\n");
    expect(readFileSync(join(checkout, "b.txt"), "utf8")).toBe("my change\n");
    expect(readFileSync(join(checkout, "new.txt"), "utf8")).toBe("untracked\n");
  });

  test("a dirty file that the new commits change stops the update and names the file", async () => {
    push("a.txt", "a2\n");
    const before = git(checkout, "rev-parse", "HEAD");
    writeFileSync(join(checkout, "a.txt"), "my change\n");
    const error = await fastForward(checkout, "1.0.0", run).catch((caught) => caught);
    expect(error).toBeInstanceOf(SandError);
    expect(error.message).toContain("a.txt");
    expect(error.message).toContain("worktree add <path> v1.0.0");
    expect(error.message).toContain("Sand did not change anything");
    // Nothing changed: the commit, the file, and no stash.
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before);
    expect(readFileSync(join(checkout, "a.txt"), "utf8")).toBe("my change\n");
    expect(git(checkout, "stash", "list")).toBe("");
  });

  test("an untracked file that the new commits add stops the update", async () => {
    push("c.txt", "c\n");
    writeFileSync(join(checkout, "c.txt"), "mine\n");
    const error = await fastForward(checkout, "1.0.0", run).catch((caught) => caught);
    expect(error).toBeInstanceOf(SandError);
    expect(error.message).toContain("c.txt");
  });
});
