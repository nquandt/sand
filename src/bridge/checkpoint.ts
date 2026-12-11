/**
 * Checkpoints (docs/session-state.md, sections 3 and 4): the bridge saves the state of the workspace outside the
 * sandbox, then commits it with one manifest.
 *
 * 1. The native mirror copies the new bytes of the harness files.
 * 2. For each Git repository: a work-in-progress (WIP) commit of the working tree, made with a temporary index and a
 *    temporary object folder. The real index, the refs, and the object folder of the repository do not change. Then
 *    a Git bundle of the branches, the tags, and the WIP commit, without the history of the remote-tracking refs.
 *    The bundle and `.git/index` go to the store as objects.
 * 3. The files outside Git: rebuildable folders are skipped; secret files go to the area `sealed` (the control plane
 *    seals them); other files go to `objects` up to the size limits; the others are in the excluded report.
 * 4. The manifest goes to the control plane. The control plane checks the files and stores the manifest.
 *
 * Git runs as the same user as the agent, thus the Git configuration of the repository gives no more rights. Hooks
 * and the file system monitor are off, and a commit is never signed.
 */
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { CheckpointExcludedReason, CheckpointFile, CheckpointManifest, CheckpointRepo } from "../contract/session.ts";
import { type SeenStat, unchanged } from "./file-time.ts";
import type { NativeEntry, PutFile } from "./mirror.ts";

/** The folder names that the recipe setup makes again. A checkpoint skips them. */
export const REBUILDABLE = new Set([
  "node_modules", ".venv", "venv", "__pycache__", "target", ".gradle", ".next", ".nuxt", "dist", "build",
  ".cache", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".turbo", ".parcel-cache",
]);

/** True for a secret file name: `.env*`, keys, certificates with keys, and credential files. */
export function isSecretName(name: string): boolean {
  return (
    /^\.env(\..*)?$/.test(name) ||
    /\.(pem|key|p12|pfx|jks|keystore)$/i.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(name) ||
    ["credentials", "credentials.json", ".npmrc", ".pypirc", ".netrc", ".git-credentials"].includes(name)
  );
}

export const CHECKPOINT_LIMITS = {
  /** The largest kept file outside Git. */
  fileBytes: 20 * 1024 * 1024,
  /** All kept files outside Git together. */
  totalBytes: 500 * 1024 * 1024,
  /** The largest secret file (one sealed part). */
  sealedBytes: 1024 * 1024,
};

const MAX_EXCLUDED = 10_000;
const MAX_REBUILDABLE = 10_000;
const MAX_DEPTH = 12;
const PART = 4 * 1024 * 1024;

export interface PostResult {
  status: number;
  body: unknown;
}

export interface CheckpointOptions {
  /** The workspace folder (/workspace). Paths in the manifest are relative to it. */
  workspace: string;
  put: PutFile;
  /** `POST /bridge/v1/sessions/{id}/checkpoints`. */
  post: (manifest: CheckpointManifest) => Promise<PostResult>;
  /** The native mirror. A checkpoint syncs it first. */
  mirror?: { sync(): Promise<void>; snapshot(): NativeEntry[]; readonly enabled: boolean };
  /** The last Sand event number that the bridge has. The native state includes the events until it. */
  bridgeSeq: () => number;
  /** The file for the state of the checkpointer (known objects, hashes, the last repository states). */
  statePath: string;
  /** A folder for temporary files (the temporary index, objects, and bundles). */
  tempDir: string;
  harnessVersion?: () => string | null;
  /** The image recipe of the sandbox (`/etc/sand-image`). */
  image?: () => string | null;
  log?: (line: string) => void;
  limits?: Partial<typeof CHECKPOINT_LIMITS>;
  /** The wait before the control plane has the events. Default: 1 second, 30 times. */
  eventWaitMs?: number;
  eventWaitTries?: number;
}

export interface CheckpointResult {
  id: string;
  at: string;
}

interface FileCache extends SeenStat {
  hash: string;
}

interface CheckpointState {
  /** The keys that the store has (`objects/<hash>`, `sealed/<hash>`). */
  stored: string[];
  /** The hash of each file outside Git, by path. */
  files: Record<string, FileCache>;
  /** The last record of each repository, by path, with the key of its state. */
  repos: Record<string, { key: string; record: CheckpointRepo }>;
}

/** No more checkpoints: the control plane keeps no session files. */
class StoreOff extends Error {}

export class Checkpointer {
  private state: CheckpointState = { stored: [], files: {}, repos: {} };
  private stored = new Set<string>();
  private running: Promise<CheckpointResult | null> | null = null;
  private disabled = false;
  private readonly log: (line: string) => void;
  private readonly limits: typeof CHECKPOINT_LIMITS;
  /** The time of the last checkpoint that the control plane stored, in milliseconds. */
  lastAt = 0;

  constructor(private readonly options: CheckpointOptions) {
    this.log = options.log ?? ((line) => process.stderr.write(`sand-bridge: ${line}\n`));
    this.limits = { ...CHECKPOINT_LIMITS, ...options.limits };
    if (existsSync(options.statePath)) {
      try {
        this.state = { stored: [], files: {}, repos: {}, ...(JSON.parse(readFileSync(options.statePath, "utf8")) as Partial<CheckpointState>) };
        this.stored = new Set(this.state.stored);
      } catch {
        // A damaged state file: hash and send the files again. The store skips the objects that it has.
      }
    }
  }

  /** False after the control plane said that it keeps no session files. */
  get enabled(): boolean {
    return !this.disabled;
  }

  /** Take a checkpoint now. A call during a checkpoint waits for it, then takes a new one. Null: no store. */
  async run(): Promise<CheckpointResult | null> {
    if (this.disabled) return null;
    while (this.running) await this.running.catch(() => null);
    this.running = this.once().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** True while a checkpoint runs. */
  get busy(): boolean {
    return this.running !== null;
  }

  private async once(): Promise<CheckpointResult | null> {
    try {
      return await this.take();
    } catch (error) {
      if (error instanceof StoreOff) {
        this.disabled = true;
        this.log("the control plane keeps no session files; checkpoints are off");
        return null;
      }
      throw error;
    }
  }

  private async take(): Promise<CheckpointResult> {
    const at = new Date().toISOString();
    const bridgeSeq = this.options.bridgeSeq();
    const mirror = this.options.mirror;
    if (mirror?.enabled) await mirror.sync();
    if (mirror && !mirror.enabled) throw new StoreOff();
    const native = mirror?.snapshot() ?? [];
    const scan = new Scan(this, this.limits);
    await scan.walk(this.options.workspace, ".", 0);
    const manifest: CheckpointManifest = {
      version: 1,
      at,
      bridgeSeq,
      native,
      repos: scan.repos,
      files: scan.files,
      excluded: scan.excluded.slice(0, MAX_EXCLUDED),
      excludedMore: Math.max(0, scan.excluded.length - MAX_EXCLUDED),
      rebuildable: scan.rebuildable.slice(0, MAX_REBUILDABLE),
      harnessVersion: this.options.harnessVersion?.() ?? null,
      image: this.options.image?.() ?? null,
    };
    const result = await this.commit(manifest);
    this.state.repos = Object.fromEntries(scan.repoKeys.map(([key, record]) => [record.path, { key, record }]));
    this.save();
    this.lastAt = Date.now();
    this.log(`checkpoint ${result.id}: ${manifest.repos.length} repositories, ${manifest.files.length} files, ${manifest.excluded.length + manifest.excludedMore} excluded`);
    return result;
  }

  private async commit(manifest: CheckpointManifest): Promise<CheckpointResult> {
    const tries = this.options.eventWaitTries ?? 30;
    for (let attempt = 0; ; attempt++) {
      const answer = await this.options.post(manifest);
      if (answer.status === 200) {
        const body = answer.body as { id?: unknown; at?: unknown };
        if (typeof body.id !== "string" || typeof body.at !== "string") throw new Error("the control plane gave no checkpoint ID");
        return { id: body.id, at: body.at };
      }
      if (answer.status === 501) throw new StoreOff();
      const code = (answer.body as { error?: { code?: unknown } } | null)?.error?.code;
      if (answer.status === 409 && code === "events_pending" && attempt < tries) {
        // The bridge sends the events of the spool now. Wait for them.
        await Bun.sleep(this.options.eventWaitMs ?? 1000);
        continue;
      }
      if (answer.status === 409 && code === "missing_files") {
        // The store does not have a file that the bridge thought it has: forget all known keys. The next checkpoint
        // sends each file again, and the store skips the objects that it has.
        this.stored.clear();
        this.save();
      }
      throw new Error(`the control plane refused the checkpoint: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`);
    }
  }

  // ------------------------------------------------------------ for the scan

  /** The last record of a repository if its state key did not change. */
  knownRepo(path: string, key: string): CheckpointRepo | null {
    const known = this.state.repos[path];
    return known && known.key === key && this.stored.has(`objects/${known.record.bundle}`) ? known.record : null;
  }

  /** The SHA-256 of a file, from the cache when the stat proves no change (`unchanged`). */
  hashOf(path: string, file: string, stat: Required<SeenStat>): string {
    const known = this.state.files[path];
    if (known && unchanged(known, stat.size, stat.mtimeMs)) return known.hash;
    const hash = hashFile(file);
    this.state.files[path] = { ...stat, hash };
    return hash;
  }

  /** Send a file to `objects/<hash>` if the store does not have it. */
  async putObject(file: string, hash: string, size: number): Promise<void> {
    const key = `objects/${hash}`;
    if (this.stored.has(key)) return;
    const fd = openSync(file, "r");
    try {
      let offset = 0;
      let restarted = false;
      do {
        const length = Math.min(PART, size - offset);
        const data = new Uint8Array(length);
        if (length > 0) readSync(fd, data, 0, length, offset);
        const result = await this.options.put(key, offset, data, offset === 0 ? size : undefined);
        if (result.status === 409 && !restarted) {
          restarted = true;
          offset = 0;
          continue;
        }
        if (result.status === 501) throw new StoreOff();
        if (result.status < 200 || result.status >= 300) throw new Error(`the control plane answered ${result.status} for ${key}`);
        if (offset === 0 && result.size === size) break;
        offset += length;
      } while (offset < size);
    } finally {
      closeSync(fd);
    }
    this.stored.add(key);
  }

  /** Send a secret file to `sealed/<hash>`. Returns a reason when the control plane cannot keep it. */
  async putSealed(file: string, hash: string): Promise<CheckpointExcludedReason | null> {
    const key = `sealed/${hash}`;
    if (this.stored.has(key)) return null;
    const result = await this.options.put(key, 0, new Uint8Array(readFileSync(file)));
    if (result.status === 501) return "no_seal_key";
    if (result.status === 413) return "total_limit";
    if (result.status < 200 || result.status >= 300) throw new Error(`the control plane answered ${result.status} for a sealed file`);
    this.stored.add(key);
    return null;
  }

  get tempDir(): string {
    return this.options.tempDir;
  }

  logLine(line: string): void {
    this.log(line);
  }

  private save(): void {
    this.state.stored = [...this.stored];
    const temp = `${this.options.statePath}.new`;
    writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(temp, this.options.statePath);
  }
}

/** One walk of the workspace. */
class Scan {
  repos: CheckpointRepo[] = [];
  repoKeys: [string, CheckpointRepo][] = [];
  files: CheckpointFile[] = [];
  excluded: { path: string; size: number; reason: CheckpointExcludedReason }[] = [];
  rebuildable: string[] = [];
  private keptBytes = 0;

  constructor(
    private readonly owner: Checkpointer,
    private readonly limits: typeof CHECKPOINT_LIMITS,
  ) {}

  /** Walk a folder that Git does not track. A folder with `.git` is a repository. */
  async walk(dir: string, rel: string, depth: number): Promise<void> {
    if (existsSync(join(dir, ".git"))) {
      await this.repo(dir, rel, depth);
      return;
    }
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = rel === "." ? entry.name : `${rel}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (REBUILDABLE.has(entry.name)) this.rebuildable.push(path);
        else await this.walk(full, path, depth + 1);
      } else if (entry.isFile()) {
        await this.file(full, path);
      }
    }
  }

  /** Keep one file outside Git, by its class. */
  private async file(full: string, path: string): Promise<void> {
    let stat;
    // Before the stat (see `unchanged`).
    const seenMs = Date.now();
    try {
      stat = lstatSync(full);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    const size = stat.size;
    const secret = isSecretName(basename(full));
    const keep = path === ".sand/keep" || path.startsWith(".sand/keep/");
    if (secret && size > this.limits.sealedBytes) return void this.excluded.push({ path, size, reason: "secret_too_large" });
    if (!secret && !keep && size > this.limits.fileBytes) return void this.excluded.push({ path, size, reason: "too_large" });
    if (!secret && this.keptBytes + size > this.limits.totalBytes) return void this.excluded.push({ path, size, reason: "total_limit" });
    let hash: string;
    try {
      hash = this.owner.hashOf(path, full, { size, mtimeMs: stat.mtimeMs, seenMs });
    } catch {
      return void this.excluded.push({ path, size, reason: "unreadable" });
    }
    if (secret) {
      const reason = await this.owner.putSealed(full, hash);
      if (reason) return void this.excluded.push({ path, size, reason });
    } else {
      await this.owner.putObject(full, hash, size);
      this.keptBytes += size;
    }
    this.files.push({ path, hash, size, mode: stat.mode & 0o7777, secret });
  }

  /** The Git state of one repository, and its ignored files. */
  private async repo(dir: string, rel: string, depth: number): Promise<void> {
    const git = new Git(dir);
    const common = (await git.out(["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
    const gitDir = (await git.out(["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
    if (!common || !gitDir) {
      this.owner.logLine(`checkpoint: ${rel} has a .git that Git does not read; it is not in the checkpoint`);
      return;
    }
    const head = (await git.out(["rev-parse", "--verify", "-q", "HEAD^{commit}"], true)).trim() || null;
    const ref = (await git.out(["symbolic-ref", "-q", "HEAD"], true)).trim() || null;
    const temp = mkdtempSync(join(this.owner.tempDir, "ckp-"));
    try {
      const objects = join(temp, "objects");
      mkdirSync(objects);
      const index = join(temp, "index");
      const realIndex = join(gitDir, "index");
      if (existsSync(realIndex)) copyFileSync(realIndex, index);
      const env = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, "objects") };
      if (!existsSync(realIndex) && head) await git.out(["read-tree", head], false, env);
      // The staged state: the tree of a copy of the real index. Conflict stages have no tree: then no staged commit.
      let stagedTree = "";
      if (existsSync(realIndex)) {
        const stagedIndex = join(temp, "index.staged");
        copyFileSync(realIndex, stagedIndex);
        stagedTree = (await git.out(["write-tree"], true, { ...env, GIT_INDEX_FILE: stagedIndex })).trim();
      }
      // The untracked files that Git does not ignore. A folder with "/" at the end is a repository in the repository.
      const untracked = split(await git.out(["ls-files", "-z", "--others", "--exclude-standard"], false, env));
      const nested = untracked.filter((path) => path.endsWith("/")).map((path) => path.slice(0, -1));
      const secrets = untracked.filter((path) => !path.endsWith("/") && isSecretName(basename(path)));
      // A secret file goes sealed, not into the WIP commit. A repository in the repository has its own record, and
      // `git add` fails on one with no commit. Thus the pathspec excludes both.
      const pathspec = [".", ...[...secrets, ...nested].map((path) => `:(exclude,literal)${path}`)].join("\0");
      await git.out(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], false, env, pathspec);
      const tree = (await git.out(["write-tree"], false, env)).trim();
      const refs = (await git.out(["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags", "refs/remotes"])).trim();
      const indexHash = existsSync(realIndex) ? hashFile(realIndex) : null;
      const key = createHash("sha256").update([head, ref, tree, refs, indexHash].join("\n")).digest("hex");
      let record = this.owner.knownRepo(rel, key);
      if (!record) {
        const wip = (await git.out(["commit-tree", "--no-gpg-sign", tree, ...(head ? ["-p", head] : []), "-m", "sand checkpoint"], false, { ...env, ...WIP_AUTHOR })).trim();
        const staged = stagedTree
          ? (await git.out(["commit-tree", "--no-gpg-sign", stagedTree, ...(head ? ["-p", head] : []), "-m", "sand staged"], false, { ...env, ...WIP_AUTHOR })).trim()
          : null;
        const bundle = join(temp, "repo.bundle");
        const remoteRefs = refs.split("\n").filter((line) => line.includes(" refs/remotes/"));
        // A bundle lists only refs, and the real repository must not change. Thus a temporary Git folder has a copy of
        // the refs and `refs/sand/wip`; its objects are the temporary objects, with the objects of the repository.
        const gitTemp = join(temp, "git");
        mkdirSync(join(gitTemp, "refs"), { recursive: true });
        mkdirSync(join(gitTemp, "objects"));
        writeFileSync(join(gitTemp, "HEAD"), `ref: ${WIP_REF}\n`);
        writeFileSync(join(gitTemp, "packed-refs"), `${refs ? `${refs}\n` : ""}${wip} ${WIP_REF}\n${staged ? `${staged} ${STAGED_REF}\n` : ""}`);
        const bundleEnv = { GIT_DIR: gitTemp, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, "objects") };
        await git.out(["bundle", "create", "-q", bundle, "--branches", "--tags", WIP_REF, ...(staged ? [STAGED_REF] : []), ...(remoteRefs.length ? ["--not", "--remotes"] : [])], false, bundleEnv);
        const bundleSize = statSync(bundle).size;
        const bundleHash = hashFile(bundle);
        await this.owner.putObject(bundle, bundleHash, bundleSize);
        let indexSize = 0;
        if (indexHash) {
          // A copy: the agent can change the index while the upload runs.
          const copy = join(temp, "index.copy");
          copyFileSync(realIndex, copy);
          const copyHash = hashFile(copy);
          indexSize = statSync(copy).size;
          await this.owner.putObject(copy, copyHash, indexSize);
          record = { ...this.recordBase(rel, head, ref, wip, bundleHash, bundleSize), staged, index: copyHash, indexSize, remotes: await remotes(git), tracking: tracking(remoteRefs) };
        } else {
          record = { ...this.recordBase(rel, head, ref, wip, bundleHash, bundleSize), staged, index: null, indexSize, remotes: await remotes(git), tracking: tracking(remoteRefs) };
        }
      }
      this.repos.push(record);
      this.repoKeys.push([key, record]);
      for (const path of secrets) await this.file(join(dir, path), joinRel(rel, path));
      // The ignored files: one entry for an ignored folder.
      const ignored = split(await git.out(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], false, env));
      for (const entry of ignored) {
        const path = entry.replace(/\/$/, "");
        const full = join(dir, ...path.split("/"));
        const relPath = joinRel(rel, path);
        if (entry.endsWith("/")) {
          if (REBUILDABLE.has(basename(path))) this.rebuildable.push(relPath);
          else await this.walk(full, relPath, depth + 1);
        } else if (!lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
          await this.file(full, relPath);
        }
      }
      for (const path of nested) await this.walk(join(dir, ...path.split("/")), joinRel(rel, path), depth + 1);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  private recordBase(path: string, head: string | null, ref: string | null, wip: string, bundle: string, bundleSize: number) {
    return { path, head, ref, wip, bundle, bundleSize };
  }
}

/** The ref of the WIP commit in a bundle. Only the bundle has it, never the repository. */
export const WIP_REF = "refs/sand/wip";
/** The ref of the staged commit in a bundle. */
export const STAGED_REF = "refs/sand/staged";

const WIP_AUTHOR = {
  GIT_AUTHOR_NAME: "sand", GIT_AUTHOR_EMAIL: "sand@localhost", GIT_COMMITTER_NAME: "sand", GIT_COMMITTER_EMAIL: "sand@localhost",
};

const joinRel = (rel: string, path: string) => (rel === "." ? path : `${rel}/${path}`);

const split = (text: string) => text.split("\0").filter(Boolean);

function tracking(lines: string[]): { ref: string; sha: string }[] {
  return lines
    .map((line) => line.split(" "))
    .filter(([sha, ref]) => sha && ref && !ref.endsWith("/HEAD"))
    .map(([sha, ref]) => ({ ref: ref!, sha: sha! }))
    .slice(0, 5000);
}

/** The remotes, with no user name or token in the URL. */
async function remotes(git: Git): Promise<{ name: string; url: string }[]> {
  const text = await git.out(["config", "--get-regexp", "^remote\\..*\\.url$"], true);
  const found: { name: string; url: string }[] = [];
  for (const line of text.split("\n")) {
    const match = /^remote\.(.+)\.url (.+)$/.exec(line.trim());
    if (match) found.push({ name: match[1]!, url: withoutCredentials(match[2]!) });
  }
  return found.slice(0, 50);
}

export function withoutCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1");
}

function hashFile(file: string): string {
  const hash = createHash("sha256");
  const fd = openSync(file, "r");
  try {
    const buffer = new Uint8Array(PART);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** Git in one repository, with no hooks, no file system monitor, and no question on the terminal. */
export class Git {
  constructor(private readonly dir: string) {}

  /** Run a Git command. True: the exit code is 0. */
  async ok(args: string[], env: Record<string, string> = {}): Promise<boolean> {
    const child = Bun.spawn(["git", "-c", "safe.directory=*", "-c", "core.hooksPath=/dev/null", "-C", this.dir, ...args], {
      stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
    });
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    try {
      return (await child.exited) === 0;
    } finally {
      clearTimeout(timer);
    }
  }

  async out(args: string[], allowFail = false, env: Record<string, string> = {}, input?: string): Promise<string> {
    const child = Bun.spawn(
      ["git", "-c", "safe.directory=*", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-C", this.dir, ...args],
      {
        stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
      },
    );
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    try {
      const [text, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0 && !allowFail) throw new Error(`git ${args[0]} failed in ${this.dir}: ${error.trim().split("\n").at(-1) ?? code}`);
      return code === 0 ? text : "";
    } finally {
      clearTimeout(timer);
    }
  }
}
