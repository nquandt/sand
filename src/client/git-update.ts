import { SandError } from "../contract/types.ts";

/**
 * `sand update` for a program that runs from a Git checkout: fetch the branch, then fast-forward to it.
 * Uncommitted changes do not block the update when no incoming commit touches the same files. If one does, the
 * update stops before it changes anything, and names the files. It never stashes, resets or discards a change.
 */

const MAX_NAMED = 10;

function git(checkout: string, args: string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(["git", "-C", checkout, ...args], { stdin: "ignore" });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString().trim() };
}

function gitOrThrow(checkout: string, args: string[]): string {
  const result = git(checkout, args);
  if (result.code !== 0) throw new SandError("backend", `"git ${args.join(" ")}" failed: ${result.err || `exit code ${result.code}`}`);
  return result.out;
}

/** The paths with an uncommitted change: tracked changes and files that Git does not know (a rename gives both paths). */
export function dirtyFiles(checkout: string): string[] {
  const entries = gitOrThrow(checkout, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0");
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry[0] === "R" || entry[0] === "C") {
      const original = entries[++index];
      if (original) paths.push(original);
    }
  }
  return paths;
}

/** The paths that the commits of the upstream branch change, since the last commit that the checkout shares with it. */
export function incomingFiles(checkout: string, upstream: string): string[] {
  return gitOrThrow(checkout, ["diff", "--name-only", "-z", `HEAD...${upstream}`]).split("\0").filter(Boolean);
}

/** The dirty files that an incoming commit also changes. Empty: the fast-forward can run. */
export function overlappingFiles(checkout: string, upstream: string): string[] {
  const incoming = new Set(incomingFiles(checkout, upstream));
  return [...new Set(dirtyFiles(checkout))].filter((path) => incoming.has(path)).sort();
}

export function overlapMessage(checkout: string, files: string[], version: string): string {
  const shown = files.slice(0, MAX_NAMED).map((file) => `  ${file}`).join("\n");
  const more = files.length > MAX_NAMED ? `\n  and ${files.length - MAX_NAMED} more` : "";
  return (
    `the update changes files that have uncommitted changes in ${checkout}:\n${shown}${more}\n` +
    `Sand did not change anything. Commit the changes or move them to another place, then run "sand update" again. ` +
    `Or run the CLI from a clean worktree: git -C ${checkout} worktree add <path> v${version}, then bun <path>/src/cli/main.ts`
  );
}

/**
 * Fetch and fast-forward the checkout. `run` runs a Git command with the output on the terminal and gives the exit code.
 * Throws a SandError when the update cannot run; returns normally when the checkout is now at the upstream commit.
 */
export async function fastForward(
  checkout: string,
  version: string,
  run: (argv: string[]) => Promise<number>,
): Promise<void> {
  const fetch = ["git", "-C", checkout, "fetch"];
  const fetched = await run(fetch);
  if (fetched !== 0) throw new SandError("backend", `"${fetch.join(" ")}" failed with the exit code ${fetched}`);
  const upstream = git(checkout, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (upstream.code !== 0) {
    throw new SandError("invalid", `the branch of ${checkout} has no upstream branch. Run: git -C ${checkout} branch --set-upstream-to=origin/<branch>`);
  }
  const target = upstream.out.trim();
  const overlap = overlappingFiles(checkout, target);
  if (overlap.length > 0) throw new SandError("conflict", overlapMessage(checkout, overlap, version));
  // pull.rebase=false: with pull.rebase=true in the Git config, Git refuses to update a checkout with unstaged changes.
  const merge = ["git", "-C", checkout, "-c", "pull.rebase=false", "merge", "--ff-only", target];
  const merged = await run(merge);
  if (merged !== 0) throw new SandError("backend", `"${merge.join(" ")}" failed with the exit code ${merged}`);
}
