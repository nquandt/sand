import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DockerBackend } from "../src/backends/docker.ts";
import { pullWorkspaces, pushWorkspace } from "../src/client/workspace.ts";
import { DEFAULT_IMAGE } from "../src/contract/types.ts";
import { Catalog } from "../src/engine/catalog.ts";
import { Engine } from "../src/engine/engine.ts";

// This test needs Docker with Linux containers and the base image (it has git).
function baseImageIsAvailable(): boolean {
  if (process.env.SAND_TEST_DOCKER === "0") return false;
  try {
    return Bun.spawnSync(["docker", "image", "inspect", DEFAULT_IMAGE], { timeout: 15_000 }).exitCode === 0;
  } catch {
    return false;
  }
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

describe.skipIf(!baseImageIsAvailable())("workspace copy and pull on docker", () => {
  const repo = mkdtempSync(join(tmpdir(), "sand-repo-"));
  const engine = new Engine({ catalog: new Catalog(":memory:"), backends: [new DockerBackend()] });
  const name = `ws-${Date.now().toString(36)}`;
  const text = (data: Uint8Array) => new TextDecoder().decode(data);
  const run = async (script: string, cwd?: string) => {
    const result = await engine.exec(name, {
      argv: ["sh", "-c", script],
      cwd: cwd ?? `/workspace/${basename(repo)}`,
    });
    if (result.exitCode !== 0) throw new Error(text(result.stderr));
    return text(result.stdout).trimEnd();
  };

  // The test deletes the sandbox at its end (about 12 docker commands: more than the 5 s of a hook on a busy computer).
  // The hook deletes it only when the test failed before.
  afterAll(async () => {
    if (engine.list().some((record) => record.name === name)) await engine.delete(name).catch(() => {});
    rmSync(repo, { recursive: true, force: true });
  });

  test("the work goes into the sandbox and comes back as a Git ref", async () => {
    git(repo, "init", "--quiet", "--initial-branch", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "README.md"), "first\n");
    writeFileSync(join(repo, "src", "old.txt"), "old\n");
    writeFileSync(join(repo, "run.sh"), "#!/bin/sh\necho run\n");
    writeFileSync(join(repo, ".gitignore"), "ignored.txt\n");
    git(repo, "add", "--all");
    git(repo, "update-index", "--chmod=+x", "run.sh");
    git(repo, "commit", "--quiet", "-m", "first");
    // Work that is not committed: a change, a new file, a deleted file, an ignored file.
    writeFileSync(join(repo, "README.md"), "first\nlocal change\n");
    writeFileSync(join(repo, "untracked.txt"), "new\n");
    writeFileSync(join(repo, "ignored.txt"), "secret\n");
    unlinkSync(join(repo, "src", "old.txt"));
    const statusBefore = git(repo, "status", "--porcelain");
    const headBefore = git(repo, "rev-parse", "HEAD");

    await engine.create({ name, backend: "docker", image: DEFAULT_IMAGE });
    const origin = await pushWorkspace(engine, name, repo);
    expect(origin.branch).toBe("main");
    expect(origin.baseCommit).toBe(headBefore);
    expect(origin.dir).toBe(`/workspace/${basename(repo)}`);
    expect(engine.get(name).workspaces[0]?.baseCommit).toBe(headBefore);

    // The local repository did not change.
    expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
    expect(git(repo, "for-each-ref", "refs/sand")).toBe("");

    // The sandbox has the same state.
    expect(await run("git rev-parse HEAD")).toBe(headBefore);
    expect(await run("git rev-parse --abbrev-ref HEAD")).toBe("main");
    expect(await run("cat README.md")).toBe("first\nlocal change");
    expect(await run("cat untracked.txt")).toBe("new");
    expect(await run("test -x run.sh && echo executable")).toBe("executable");
    expect(await run("test ! -e src/old.txt && test ! -e ignored.txt && echo absent")).toBe("absent");
    expect(await run("git config user.email")).toBe("test@example.com");
    expect((await run("git status --porcelain")).split("\n").sort()).toEqual(
      [" D src/old.txt", " M README.md", "?? untracked.txt"].sort(),
    );

    // Work in the sandbox: one commit and one file that is not committed.
    await run("echo agent > agent.txt && git add agent.txt && git commit --quiet -m 'agent work'");
    await run("echo draft > draft.txt");

    const [pulled] = await pullWorkspaces(engine, name);
    if (!pulled) throw new Error("no pull result");
    expect(pulled.ref).toBe(`refs/sand/${name}/main`);
    expect(pulled.hasUncommittedWork).toBe(true);
    expect(pulled.ahead).toBe(2);
    expect(git(repo, "show", `${pulled.ref}:agent.txt`)).toBe("agent");
    expect(git(repo, "show", `${pulled.ref}:draft.txt`)).toBe("draft");
    expect(git(repo, "show", `${pulled.ref}:README.md`)).toBe("first\nlocal change");
    expect(git(repo, "log", "--format=%s", `${headBefore}..${pulled.ref}`).split("\n")).toEqual([
      "sand: work that is not committed",
      "agent work",
    ]);

    // The pull did not change the local worktree or the branch.
    expect(git(repo, "status", "--porcelain")).toBe(statusBefore);
    expect(git(repo, "rev-parse", "HEAD")).toBe(headBefore);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("first\nlocal change\n");

    // A second pull with no new work gives the same commit.
    expect((await pullWorkspaces(engine, name))[0]?.commit).toBe(pulled.commit);

    // A second repository goes to its own folder. A pull gives one ref for each.
    const second = mkdtempSync(join(tmpdir(), "sand-repo2-"));
    try {
      git(second, "init", "--quiet", "--initial-branch", "dev");
      git(second, "config", "user.name", "Test User");
      git(second, "config", "user.email", "test@example.com");
      writeFileSync(join(second, "b.txt"), "b\n");
      git(second, "add", "--all");
      git(second, "commit", "--quiet", "-m", "second repo");
      const other = await pushWorkspace(engine, name, second);
      expect(other.dir).toBe(`/workspace/${basename(second)}`);
      expect(pushWorkspace(engine, name, second)).rejects.toThrow(/already/);
      await run("echo more > c.txt", other.dir);
      const all = await pullWorkspaces(engine, name);
      expect(all.map((r) => r.dir).sort()).toEqual([origin.dir, other.dir].sort());
      const one = await pullWorkspaces(engine, name, { repo: basename(second) });
      expect(one).toHaveLength(1);
      expect(one[0]?.ref).toBe(`refs/sand/${name}/dev`);
      expect(git(second, "show", `${one[0]?.ref}:c.txt`)).toBe("more");
      expect(pullWorkspaces(engine, name, { into: repo })).rejects.toThrow(/2 repositories/);
      expect(pullWorkspaces(engine, name, { repo: "nothing" })).rejects.toThrow(`sand pull ${name} nothing --into <clone>`);
    } finally {
      rmSync(second, { recursive: true, force: true });
    }

    // The delete removes the container and its volumes.
    await engine.delete(name);
    expect(engine.list().some((record) => record.name === name)).toBe(false);
  }, 120_000);
});
