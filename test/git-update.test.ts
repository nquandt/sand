import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fastForward } from "../src/client/git-update.ts";
import { SandError } from "../src/contract/types.ts";

// `sand update` from a Git checkout, with real git programs: a bare origin, a checkout, and a second clone that pushes.
const root = mkdtempSync(join(tmpdir(), "sand-update-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], { env });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
const run = async (argv: string[]) => (await Bun.spawn(argv, { env, stdout: "ignore", stderr: "ignore" }).exited);

let counter = 0;
let checkout = "";
let other = "";

/** A fresh origin with the files a.txt and b.txt, the checkout of the user, and a second clone for the pushes. */
beforeEach(() => {
  const dir = join(root, String(counter++));
  const origin = join(dir, "origin.git");
  checkout = join(dir, "checkout");
  other = join(dir, "other");
  Bun.spawnSync(["git", "init", "--bare", "-b", "main", origin]);
  Bun.spawnSync(["git", "clone", origin, other], { env });
  writeFileSync(join(other, "a.txt"), "a1\n");
  writeFileSync(join(other, "b.txt"), "b1\n");
  git(other, "add", ".");
  git(other, "commit", "-m", "first");
  git(other, "push", "-u", "origin", "HEAD:main");
  Bun.spawnSync(["git", "clone", origin, checkout], { env });
});

/** A commit in the second clone that changes `file`, pushed to the origin. */
function push(file: string, text: string): void {
  writeFileSync(join(other, file), text);
  git(other, "add", ".");
  git(other, "commit", "-m", `change ${file}`);
  git(other, "push", "origin", "HEAD:main");
}

describe("fastForward", () => {
  test("a clean checkout moves to the new commit", async () => {
    push("a.txt", "a2\n");
    await fastForward(checkout, "1.0.0", run);
    expect(readFileSync(join(checkout, "a.txt"), "utf8")).toBe("a2\n");
    expect(git(checkout, "rev-parse", "HEAD")).toBe(git(other, "rev-parse", "HEAD"));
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
