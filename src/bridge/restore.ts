/**
 * The restore of a session into a new sandbox (docs/session-state.md, section 5). A new bridge (a new spool) asks the
 * control plane for the restore plan before the harness starts. With a checkpoint, the bridge puts back:
 *
 * 1. Each repository: the remotes, the commits of the bundle, the branches and tags, HEAD, the working tree (the WIP
 *    commit), the index, and the remote-tracking refs.
 * 2. The workspace files outside Git, and the sealed files (the control plane opens them).
 * 3. The native files of the harness, thus `omp --resume` continues the same conversation.
 *
 * The restore never stops at one failure: it writes a note of each part that it could not put back. The bridge puts
 * the note before the text of the first prompt, thus the agent knows what changed.
 */
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CheckpointRepo, RestorePlan } from "../contract/session.ts";
import { Git, STAGED_REF, WIP_REF } from "./checkpoint.ts";

export interface RestoreOptions {
  /** The workspace folder: the paths of the manifest are relative to it. */
  workspace: string;
  /** The home folder: the native paths are relative to it. */
  home: string;
  tempDir: string;
  plan: RestorePlan;
  /** Write one file of the session file store to `dest`. False: the store does not have it. */
  download(key: string, dest: string): Promise<boolean>;
  /** The image recipe of this sandbox. */
  image: string | null;
  log?: (line: string) => void;
}

export interface RestoreResult {
  /** The checkpoint that the bridge restored, or null. */
  checkpointId: string | null;
  /** The note for the agent, or null when there is nothing to tell. */
  note: string | null;
  /** The parts that the restore did not put back (also in the note). */
  problems: string[];
}

export async function restore(options: RestoreOptions): Promise<RestoreResult> {
  const { plan } = options;
  const checkpoint = plan.checkpoint;
  if (!checkpoint) {
    if (!plan.itemsAfter) return { checkpointId: null, note: null, problems: [] };
    const note = [
      "[sand] This session continues in a new sandbox. The session has no checkpoint: the workspace and the earlier conversation are not in this sandbox.",
      "The transcript of the session has the earlier messages. Ask the user before you do the earlier work again.",
    ].join("\n");
    return { checkpointId: null, note, problems: ["no checkpoint"] };
  }
  const manifest = checkpoint.manifest;
  const problems: string[] = [];
  const temp = mkdtempSync(join(options.tempDir, "restore-"));
  try {
    mkdirSync(options.workspace, { recursive: true });
    // The parents first: a repository in a repository is in a folder of the working tree of its parent.
    const repos = [...manifest.repos].sort((a, b) => depth(a.path) - depth(b.path));
    for (const repo of repos) {
      try {
        problems.push(...(await restoreRepo(options, repo, temp)));
      } catch (error) {
        problems.push(`the repository ${repo.path} is not restored: ${message(error)}`);
      }
    }
    for (const file of manifest.files) {
      const dest = join(options.workspace, ...file.path.split("/"));
      try {
        mkdirSync(dirname(dest), { recursive: true });
        if (!(await options.download(file.secret ? `sealed/${file.hash}` : `objects/${file.hash}`, dest))) {
          problems.push(`the file ${file.path} is not restored: the store does not have it`);
          continue;
        }
        chmodSync(dest, file.mode);
      } catch (error) {
        problems.push(`the file ${file.path} is not restored: ${message(error)}`);
      }
    }
    for (const file of manifest.native) {
      const local = file.local ?? file.path;
      const dest = join(options.home, ...local.split("/"));
      try {
        mkdirSync(dirname(dest), { recursive: true });
        if (!(await options.download(file.hash ? `objects/${file.hash}` : `native/${file.path}`, dest))) {
          problems.push(`the harness file ${local} is not restored: the store does not have it`);
          continue;
        }
        // An append file can have bytes after the checkpoint: only the bytes of the checkpoint count.
        if (!file.hash) {
          if (statSync(dest).size < file.size) problems.push(`the harness file ${local} is shorter than in the checkpoint`);
          else truncateSync(dest, file.size);
        }
      } catch (error) {
        problems.push(`the harness file ${local} is not restored: ${message(error)}`);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  for (const problem of problems) options.log?.(`restore: ${problem}`);
  return { checkpointId: checkpoint.id, note: restoreNote(options, problems), problems };
}

/** The note for the agent after a restore from a checkpoint. */
export function restoreNote(options: Pick<RestoreOptions, "plan" | "image">, problems: string[]): string {
  const checkpoint = options.plan.checkpoint!;
  const manifest = checkpoint.manifest;
  const lines = [
    `[sand] This session continues in a new sandbox. Sand restored the checkpoint of ${checkpoint.at}: the repositories, the workspace files, and this conversation.`,
  ];
  const tools = options.plan.toolsAfter;
  if (tools.length) {
    lines.push("These tool calls came after the checkpoint. Their outcome is unknown, and their changes are not in this sandbox:");
    for (const tool of tools.slice(0, 20)) lines.push(`- ${tool.name} (${tool.status})`);
    if (tools.length > 20) lines.push(`- and ${tools.length - 20} more`);
  } else if (options.plan.itemsAfter) {
    lines.push(`The session has ${options.plan.itemsAfter} items after the checkpoint. The transcript has them; this conversation does not.`);
  }
  const excluded = manifest.excluded.length + (manifest.excludedMore ?? 0);
  if (excluded) {
    lines.push(`The checkpoint did not keep ${excluded} files:`);
    for (const file of manifest.excluded.slice(0, 20)) lines.push(`- ${file.path} (${file.reason})`);
    if (excluded > 20) lines.push(`- and ${excluded - 20} more`);
  }
  if (manifest.rebuildable.length) {
    lines.push(`The checkpoint does not keep these folders; build them again when you need them: ${manifest.rebuildable.slice(0, 20).join(", ")}`);
  }
  if (manifest.image && options.image && manifest.image !== options.image) {
    lines.push(`Caution: the image recipe of this sandbox (${options.image}) is not the recipe of the checkpoint (${manifest.image}). The installed tools can be different.`);
  }
  if (problems.length) {
    lines.push("These parts are not restored:");
    for (const problem of problems.slice(0, 20)) lines.push(`- ${problem}`);
  }
  return lines.join("\n");
}

async function restoreRepo(options: RestoreOptions, repo: CheckpointRepo, temp: string): Promise<string[]> {
  const notes: string[] = [];
  const dir = repo.path === "." ? options.workspace : join(options.workspace, ...repo.path.split("/"));
  mkdirSync(dir, { recursive: true });
  const git = new Git(dir);
  if (!existsSync(join(dir, ".git"))) await git.out(["init", "-q"]);
  for (const remote of repo.remotes) {
    if (!(await git.out(["remote", "get-url", remote.name], true)).trim()) await git.out(["remote", "add", remote.name, remote.url]);
  }
  // The bundle has no remote-tracking history: first fetch the commits that it needs from the remotes.
  const fetch = new Set<string>();
  for (const entry of repo.tracking) {
    if (await has(git, entry.sha)) continue;
    const name = /^refs\/remotes\/([^/]+)\//.exec(entry.ref)?.[1];
    if (name && repo.remotes.some((remote) => remote.name === name)) fetch.add(name);
  }
  for (const name of fetch) {
    if (!(await git.ok(["fetch", "-q", "--no-tags", name]))) {
      notes.push(`${repo.path}: the fetch from the remote ${name} failed`);
    }
  }
  const bundle = join(temp, `${repo.bundle}.bundle`);
  if (!(await options.download(`objects/${repo.bundle}`, bundle))) throw new Error("the store does not have the bundle");
  const refspecs = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*", `+${WIP_REF}:${WIP_REF}`, ...(repo.staged ? [`+${STAGED_REF}:${STAGED_REF}`] : [])];
  await git.out(["fetch", "-q", "--update-head-ok", "--no-tags", bundle, ...refspecs]);
  try {
    if (repo.ref) await git.out(["symbolic-ref", "HEAD", repo.ref]);
    else if (repo.head) await git.out(["update-ref", "--no-deref", "HEAD", repo.head]);
    // The working tree of the checkpoint (with the untracked files).
    await git.out(["read-tree", "-u", "--reset", repo.wip]);
    // The index of the checkpoint: the staged changes and the conflict stages.
    let indexOk = false;
    if (repo.index) {
      const gitDir = (await git.out(["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
      const copy = join(temp, `${repo.index}.index`);
      if (await options.download(`objects/${repo.index}`, copy)) {
        copyFileSync(copy, join(gitDir, "index"));
        // The index names blobs: the staged commit of the bundle has them.
        indexOk = await git.ok(["ls-files", "-s"]);
      }
    }
    if (!indexOk) {
      const base = repo.staged ?? repo.head;
      await git.out(base ? ["read-tree", base] : ["read-tree", "--empty"]);
      if (repo.index) notes.push(`the index of ${repo.path} is not restored exactly; the index is now ${repo.staged ? "the staged changes" : "HEAD"}`);
    }
    await git.out(["update-index", "-q", "--refresh"], true);
  } finally {
    await git.out(["update-ref", "-d", WIP_REF], true);
    if (repo.staged) await git.out(["update-ref", "-d", STAGED_REF], true);
  }
  for (const entry of repo.tracking) {
    if (await has(git, entry.sha)) await git.out(["update-ref", entry.ref, entry.sha], true);
    else notes.push(`${repo.path}: the commit of ${entry.ref} is not available`);
  }
  return notes;
}

/** Write the body of a response to a file, part by part. */
export async function writeBody(response: Response, dest: string): Promise<void> {
  const fd = openSync(dest, "w", 0o600);
  try {
    if (!response.body) return;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      let done = 0;
      while (done < chunk.length) done += writeSync(fd, chunk, done);
    }
  } finally {
    closeSync(fd);
  }
}

const has = (git: Git, sha: string) => git.ok(["cat-file", "-e", `${sha}^{commit}`]);
const depth = (path: string) => (path === "." ? 0 : path.split("/").length);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
