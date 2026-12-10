import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { SandError, WORKSPACE_DIR, type WorkspaceOrigin } from "../contract/types.ts";
import type { Engine } from "../engine/engine.ts";
import { LinkUnreachableError } from "./link.ts";

/**
 * Workspace transfer between local Git checkouts and a sandbox.
 * Each repository has its own folder: /workspace/<folder>.
 *
 * The transfer goes through Git bundles, not through a file archive. Git keeps
 * the file modes and the line ends correct between Windows and Linux. The
 * bundle file goes through the stream protocol of the connection program if the
 * caller gives `files`, else (or for an old image) through the backend.
 * These functions never change the local worktree, index or branches.
 */

const IN_BUNDLE = "/state/sand/in.bundle";
const OUT_BUNDLE = "/state/sand/out.bundle";
const IDENTITY = {
  GIT_AUTHOR_NAME: "sand",
  GIT_AUTHOR_EMAIL: "sand@localhost",
  GIT_COMMITTER_NAME: "sand",
  GIT_COMMITTER_EMAIL: "sand@localhost",
};

const decoder = new TextDecoder();

export interface PullResult {
  ref: string;
  commit: string;
  /** True if the last commit holds work that the sandbox did not commit. */
  hasUncommittedWork: boolean;
  /** Number of commits that the ref has and the local HEAD does not have. */
  ahead: number;
  hostPath: string;
  /** The folder of the repository in the sandbox. */
  dir: string;
}

/** The folder name in /workspace for a local repository. */
export function workspaceFolder(root: string, folder?: string): string {
  const name = folder ?? basename(root);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new SandError(
      "invalid",
      `"${name}" cannot be a folder name in /workspace; use letters, digits, ".", "_" and "-"`,
    );
  }
  return name;
}

/** Find the Git repository of a local path. Reject a path that cannot be a workspace source. */
export async function findLocalRepository(path: string): Promise<{ root: string; head: string }> {
  const root = await git(resolve(path), ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new SandError("invalid", `"${resolve(path)}" is not in a Git repository`);
  });
  const head = await git(root, ["rev-parse", "--verify", "HEAD"]).catch(() => {
    throw new SandError("invalid", `the repository "${root}" has no commit`);
  });
  return { root, head };
}

/** Copy the local checkout (with the work that is not committed) into the sandbox. */
export async function pushWorkspace(
  engine: Engine,
  nameOrId: string,
  path: string,
  folder?: string,
  files?: StreamFiles | null,
): Promise<WorkspaceOrigin> {
  const { root, head } = await findLocalRepository(path);
  const dir = `${WORKSPACE_DIR}/${workspaceFolder(root, folder)}`;
  if (engine.get(nameOrId).workspaces.some((w) => w.dir === dir)) {
    throw new SandError("conflict", `the sandbox has a repository in ${dir} already`);
  }
  const branch = await gitOptional(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const remoteUrl = await gitOptional(root, ["remote", "get-url", "origin"]);
  const userName = await gitOptional(root, ["config", "user.name"]);
  const userEmail = await gitOptional(root, ["config", "user.email"]);

  const temp = mkdtempSync(join(tmpdir(), "sand-push-"));
  try {
    const snapshot = await localSnapshot(root, head, temp);
    await git(root, ["update-ref", "refs/sand/push/head", head]);
    await git(root, ["update-ref", "refs/sand/push/snapshot", snapshot]);
    const bundle = join(temp, "workspace.bundle");
    try {
      await git(root, [
        "bundle",
        "create",
        "--quiet",
        bundle,
        "refs/sand/push/head",
        "refs/sand/push/snapshot",
      ]);
    } finally {
      await git(root, ["update-ref", "-d", "refs/sand/push/head"]);
      await git(root, ["update-ref", "-d", "refs/sand/push/snapshot"]);
    }

    await upload(engine, nameOrId, bundle, IN_BUNDLE, files);
    const result = await engine.exec(nameOrId, {
      argv: ["sh", "-c", IMPORT_SCRIPT, "sh", branch ?? "sand", remoteUrl ?? "", userName ?? "", userEmail ?? "", dir],
    });
    if (result.exitCode !== 0) {
      throw new SandError(
        "backend",
        `the workspace copy failed: ${decoder.decode(result.stderr).trim() || `exit code ${result.exitCode}`}`,
      );
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  const origin: WorkspaceOrigin = { dir, hostPath: root, branch, baseCommit: head, remoteUrl };
  engine.addWorkspace(nameOrId, origin);
  return origin;
}

/**
 * Bring the work of the sandbox back, one Git ref for each repository.
 * With "repo", pull only the repository in that folder of /workspace.
 * With "into", write the ref to that local repository (one repository only).
 */
export async function pullWorkspaces(
  engine: Engine,
  nameOrId: string,
  options: { repo?: string; into?: string; files?: StreamFiles | null } = {},
): Promise<PullResult[]> {
  const record = engine.get(nameOrId);
  const wanted = options.repo ? `${WORKSPACE_DIR}/${options.repo}` : null;
  let targets = record.workspaces
    .filter((w) => !wanted || w.dir === wanted)
    .map((w) => ({ dir: w.dir, hostPath: w.hostPath }));
  if (options.into) {
    if (targets.length > 1) {
      throw new SandError(
        "invalid",
        `the sandbox "${record.name}" has ${targets.length} repositories; use "sand pull ${record.name} <repo> --into <path>"`,
      );
    }
    targets = [{ dir: targets[0]?.dir ?? wanted ?? WORKSPACE_DIR, hostPath: options.into }];
  }
  if (targets.length === 0) {
    throw new SandError(
      "invalid",
      `the sandbox "${record.name}" has no local clone of ${wanted ? `"${options.repo}"` : "its repository"} on record ` +
        `(for example, the web page made it). Clone the repository on this computer, then run: ` +
        `sand pull ${record.name} ${options.repo ?? "<repo>"} --into <clone>. In the sandbox, "sand-handoff" shows the commands`,
    );
  }
  const results: PullResult[] = [];
  for (const target of targets) {
    results.push(await pullWorkspace(engine, record.id, target.dir, target.hostPath, options.files));
  }
  return results;
}

/**
 * Bring the work of one repository back as a Git ref in the local repository.
 * The ref is refs/sand/<sandbox name>/<branch>.
 */
export async function pullWorkspace(
  engine: Engine,
  nameOrId: string,
  dir: string,
  target: string,
  files?: StreamFiles | null,
): Promise<PullResult> {
  const record = engine.get(nameOrId);
  const root = await git(resolve(target), ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new SandError("invalid", `"${resolve(target)}" is not in a Git repository`);
  });

  const result = await engine.exec(nameOrId, { argv: ["sh", "-c", EXPORT_SCRIPT, "sh", dir] });
  if (result.exitCode !== 0) {
    throw new SandError(
      "backend",
      `the export failed: ${decoder.decode(result.stderr).trim() || `exit code ${result.exitCode}`}`,
    );
  }
  const [commit, dirty, branch] = decoder.decode(result.stdout).trim().split(" ");
  if (!commit || !branch) throw new SandError("backend", "the export gave no commit");

  const safeBranch = branch === "HEAD" ? "detached" : branch;
  const ref = `refs/sand/${record.name}/${safeBranch}`;
  const temp = mkdtempSync(join(tmpdir(), "sand-pull-"));
  try {
    const bundle = await download(engine, nameOrId, OUT_BUNDLE, temp, files);
    await git(root, ["fetch", "--quiet", "--no-tags", bundle, `+refs/sand/out:${ref}`]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  const ahead = Number(await git(root, ["rev-list", "--count", `HEAD..${ref}`]));
  return { ref, commit, hasUncommittedWork: dirty === "1", ahead, hostPath: root, dir };
}

/**
 * The copy of one file through the stream protocol of the connection program
 * (see linkCopy in link.ts): no encoding, and no full copy in memory.
 */
export interface StreamFiles {
  /** Copy the local file `local` to the path `remote` in the sandbox. */
  put(local: string, remote: string): Promise<unknown>;
  /** Copy the file `remote` of the sandbox into the local folder `folder`. */
  get(remote: string, folder: string): Promise<unknown>;
}

/**
 * True: the stream copy did not start, thus the backend copies the file. The sandbox does not have the stream protocol
 * (an old image), or the local sand-link did not reach it (LinkUnreachableError: a new sandbox has no DNS record of
 * its address yet).
 */
const useBackend = (error: unknown) =>
  error instanceof LinkUnreachableError || (error instanceof SandError && error.code === "unsupported");

/** Copy the local file `local` to `remote` in the sandbox: through `files`, else through the backend. Exported for the tests. */
export async function upload(engine: Engine, name: string, local: string, remote: string, files?: StreamFiles | null): Promise<void> {
  if (files) {
    try {
      await files.put(local, remote);
      return;
    } catch (error) {
      if (!useBackend(error)) throw error;
    }
  }
  await engine.putFile(name, remote, new Uint8Array(readFileSync(local)), 0o600);
}

/** Copy the file `remote` of the sandbox into `folder`. Return the local path. Exported for the tests. */
export async function download(engine: Engine, name: string, remote: string, folder: string, files?: StreamFiles | null): Promise<string> {
  const local = join(folder, basename(remote));
  if (files) {
    try {
      await files.get(remote, folder);
      return local;
    } catch (error) {
      if (!useBackend(error)) throw error;
    }
  }
  writeFileSync(local, await engine.getFile(name, remote));
  return local;
}

/**
 * Make a commit of the full local worktree state: tracked changes and files
 * that are not tracked and not ignored. A temporary index does the work, thus
 * the real index and the worktree do not change.
 */
async function localSnapshot(root: string, head: string, temp: string): Promise<string> {
  const index = join(temp, "index");
  const realIndex = resolve(root, await git(root, ["rev-parse", "--git-path", "index"]));
  if (existsSync(realIndex)) copyFileSync(realIndex, index);
  const env = { GIT_INDEX_FILE: index };
  await git(root, ["add", "--all"], env);
  const tree = await git(root, ["write-tree"], env);
  if (tree === (await git(root, ["rev-parse", `${head}^{tree}`]))) return head;
  return git(
    root,
    ["commit-tree", tree, "-p", head, "-m", "sand: local work that is not committed"],
    IDENTITY,
  );
}

async function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn(["git", "-C", cwd, ...args], {
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new SandError("backend", `git ${args[0]} failed: ${stderr.trim() || `exit code ${exitCode}`}`);
  }
  return stdout.trim();
}

async function gitOptional(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await git(cwd, args)) || null;
  } catch {
    return null;
  }
}

// Arguments: branch, origin URL, user name, user email, folder.
const IMPORT_SCRIPT = `
set -eu
mkdir -p "$5"
cd "$5"
command -v git >/dev/null 2>&1 || { echo "the image has no git" >&2; exit 4; }
if [ -n "$(ls -A .)" ]; then echo "$5 is not empty" >&2; exit 5; fi
git init --quiet --initial-branch "$1" .
git fetch --quiet ${IN_BUNDLE} 'refs/sand/push/*:refs/sand/push/*'
git reset --quiet --hard refs/sand/push/head
git restore --source=refs/sand/push/snapshot --worktree -- .
git update-ref refs/sand/base refs/sand/push/head
git update-ref -d refs/sand/push/head
git update-ref -d refs/sand/push/snapshot
[ -z "$2" ] || git remote add origin "$2"
[ -z "$3" ] || git config user.name "$3"
[ -z "$4" ] || git config user.email "$4"
rm -f ${IN_BUNDLE}
`;

// Output: "<commit> <1 if the commit holds uncommitted work, else 0> <branch>".
const EXPORT_SCRIPT = `
set -eu
cd "$1" 2>/dev/null || { echo "$1 does not exist" >&2; exit 3; }
[ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$1" ] || { echo "$1 has no Git repository" >&2; exit 3; }
head=$(git rev-parse HEAD)
index="/tmp/sand-index.$$"
cp "$(git rev-parse --git-path index)" "$index" 2>/dev/null || true
GIT_INDEX_FILE="$index" git add --all
tree=$(GIT_INDEX_FILE="$index" git write-tree)
rm -f "$index"
if [ "$tree" = "$(git rev-parse 'HEAD^{tree}')" ]; then
  commit=$head
  dirty=0
elif prev=$(git rev-parse --quiet --verify refs/sand/out) \
   && [ "$(git rev-parse "$prev^{tree}")" = "$tree" ] \
   && [ "$(git rev-parse --quiet --verify "$prev^" || true)" = "$head" ]; then
  # The work did not change after the last export. Use the same commit.
  commit=$prev
  dirty=1
else
  commit=$(GIT_AUTHOR_NAME=sand GIT_AUTHOR_EMAIL=sand@localhost GIT_COMMITTER_NAME=sand GIT_COMMITTER_EMAIL=sand@localhost \\
    git commit-tree "$tree" -p "$head" -m "sand: work that is not committed")
  dirty=1
fi
git update-ref refs/sand/out "$commit"
mkdir -p /state/sand
rm -f ${OUT_BUNDLE}
if git rev-parse --quiet --verify refs/sand/base >/dev/null && [ "$commit" != "$(git rev-parse refs/sand/base)" ] \\
   && git merge-base --is-ancestor refs/sand/base "$commit"; then
  git bundle create --quiet ${OUT_BUNDLE} refs/sand/out ^refs/sand/base
else
  git bundle create --quiet ${OUT_BUNDLE} refs/sand/out
fi
echo "$commit $dirty $(git rev-parse --abbrev-ref HEAD)"
`;

/**
 * The copies of the --from checkouts of "sand new": they come before the sandbox gets its token and settings (the
 * control plane takes the repositories of the record, the remotes of the checkouts, with the token). A failure there
 * would leave a sandbox that runs with no token and no checkout, thus `remove` removes the new sandbox and the error
 * says so; the person runs the same command again. If the removal fails too, the error says how to remove it.
 */
export async function removeOnFailure(name: string, copy: () => Promise<void>, remove: () => Promise<void>): Promise<void> {
  try {
    await copy();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const code = error instanceof SandError ? error.code : "backend";
    try {
      await remove();
    } catch (removal) {
      const why = removal instanceof Error ? removal.message : String(removal);
      throw new SandError(
        code,
        `${reason}. The new sandbox "${name}" has no token and no settings, and sand could not remove it (${why}): ` +
          `run "sand delete ${name}", then "sand new" again`,
        { cause: error },
      );
    }
    throw new SandError(code, `${reason}. sand removed the new sandbox "${name}"; run the same "sand new" again`, { cause: error });
  }
}
