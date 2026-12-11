/**
 * The native mirror (docs/session-state.md, section 2): the bridge copies the native files of the harness to the
 * session file store of the control plane while the agent works. A lost sandbox thus does not lose them.
 *
 * - A `.jsonl` file only grows. The mirror sends only the new bytes, to the key `native/<path>`. `<path>` is relative
 *   to the home folder. A file that became smaller starts again at the offset 0.
 * - Each other file goes to `objects/<sha256>` when its content changes. An object never changes.
 * - The mirror sends at most `partBytes` in one request. A conflict (409) has the size of the store: the mirror
 *   continues there, or starts the file again.
 * - A control plane without a file store answers 501: the mirror then stops for this bridge process.
 * - `mirror.json` keeps what the store has, thus a bridge restart does not send the files again.
 *
 * The mirror is transport only. A checkpoint (part B) names the bytes and objects that make one consistent state.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export interface PutResult {
  status: number;
  /** The size that the store has, in the answer to a write or to a conflict. */
  size?: number;
}

/** Write a part of a file. `total`: the full size of an object, on its first part (the store skips a known object). */
export type PutFile = (key: string, offset: number, data: Uint8Array, total?: number) => Promise<PutResult>;

/** A native file as a checkpoint names it: a `.jsonl` file by the bytes that the store has, another file by its object. */
export interface NativeEntry {
  path: string;
  size: number;
  hash?: string;
  /** The path relative to the home folder, when the key has a prefix. */
  local?: string;
}

export interface MirrorOptions {
  /** The home folder of the harness. The keys are relative to it. */
  home: string;
  /** The files and folders to copy, as absolute paths. A folder includes all files in it. */
  roots: () => string[];
  put: PutFile;
  /** The file for the state of the mirror. */
  statePath: string;
  log?: (line: string) => void;
  /** At most this number of bytes in one request. Default: 4 MiB. */
  partBytes?: number;
  /**
   * A first key segment for the `.jsonl` files, for example the ID of the checkpoint of a restore. An append blob of
   * the store can have bytes after the checkpoint (from the old sandbox); a restored file then continues under a new key.
   */
  prefix?: () => string | null;
}

interface FileState {
  /** For a `.jsonl` file: the bytes that the store has. For another file: the size of the last object. */
  size: number;
  mtimeMs: number;
  /** The clock (`Date.now()`) just before the stat that gave `mtimeMs`. Absent in a state file of an older bridge. */
  seenMs?: number;
  /** The SHA-256 of the last object, for a file that is not `.jsonl`. */
  hash?: string;
}

/**
 * A file time is not a full proof that the content did not change. The kernel sets it from a coarse clock (one tick,
 * for example 4 ms) and the file system can round it (1 s on some, 2 s on FAT). A file written again with the same
 * size within one step of that clock keeps the same time. Thus a stat with a time less than this before the stat is
 * not trusted: the next sync reads the content again. It is a "racy" entry, as in Git.
 */
const RACY_MS = 3000;

interface MirrorState {
  files: Record<string, FileState>;
}

const SEGMENT = /^[A-Za-z0-9._@+=,~-]{1,200}$/;

/** The relative path of a file as a key path, or null if the store does not permit it. */
function keyPath(home: string, file: string): string | null {
  const rel = relative(home, file);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  const parts = rel.split(sep);
  if (parts.length > 15 || !parts.every((part) => SEGMENT.test(part) && part !== "." && part !== "..")) return null;
  const path = parts.join("/");
  return path.length + "native/".length <= 1024 ? path : null;
}

export class NativeMirror {
  private state: MirrorState = { files: {} };
  private disabled = false;
  private running: Promise<void> | null = null;
  private again = false;
  private readonly log: (line: string) => void;
  private readonly partBytes: number;

  constructor(private readonly options: MirrorOptions) {
    this.log = options.log ?? ((line) => process.stderr.write(`sand-bridge: ${line}\n`));
    this.partBytes = options.partBytes ?? 4 * 1024 * 1024;
    if (existsSync(options.statePath)) {
      try {
        this.state = { files: {}, ...(JSON.parse(readFileSync(options.statePath, "utf8")) as Partial<MirrorState>) };
      } catch {
        // A damaged state file: send all files again. The store accepts the same bytes again.
      }
    }
  }

  /** The files that the store has now, for a checkpoint. Call it after `sync`. Files that are gone are not in it. */
  snapshot(): NativeEntry[] {
    const entries: NativeEntry[] = [];
    for (const [path, file] of Object.entries(this.state.files).sort(([a], [b]) => a.localeCompare(b))) {
      if (!existsSync(join(this.options.home, ...path.split("/")))) continue;
      if (file.hash) {
        entries.push({ path, size: file.size, hash: file.hash });
        continue;
      }
      const key = this.appendKey(path);
      entries.push(key === path ? { path, size: file.size } : { path: key, size: file.size, local: path });
    }
    return entries;
  }

  /** False after the control plane said that it keeps no session files. */
  get enabled(): boolean {
    return !this.disabled;
  }

  /** Copy the changes now. A call during a copy makes one more copy after it. */
  sync(): Promise<void> {
    if (this.disabled) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.once();
        } while (this.again && !this.disabled);
      } catch (error) {
        this.log(`the native mirror failed; it tries again later: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private files(): string[] {
    const found = new Set<string>();
    for (const root of this.options.roots()) {
      if (!existsSync(root)) continue;
      const stat = statSync(root);
      if (stat.isFile()) {
        found.add(root);
        continue;
      }
      if (!stat.isDirectory()) continue;
      for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) found.add(join(entry.parentPath, entry.name));
      }
    }
    return [...found].sort();
  }

  private async once(): Promise<void> {
    for (const file of this.files()) {
      if (this.disabled) return;
      const path = keyPath(this.options.home, file);
      if (path === null) continue;
      // Before the stat: a write after this time has a file time of at least this time less RACY_MS.
      const seenMs = Date.now();
      let stat;
      try {
        stat = statSync(file);
      } catch {
        continue;
      }
      const known = this.state.files[path];
      const jsonl = path.endsWith(".jsonl");
      // A `.jsonl` file only grows: its size alone shows the change. Another file with a recent time can have
      // new content with the same size and time; the object step compares the hash.
      if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size && (jsonl || known.mtimeMs < (known.seenMs ?? 0) - RACY_MS)) continue;
      const done = jsonl ? await this.append(file, path, stat.size, known) : await this.object(file, known);
      if (!done) return;
      this.state.files[path] = { ...done, mtimeMs: stat.mtimeMs, seenMs };
      this.save();
    }
  }

  /** Send the new bytes of a file that only grows. Returns the new state, or null when the mirror must stop now. */
  private async append(file: string, path: string, size: number, known: FileState | undefined): Promise<Omit<FileState, "mtimeMs"> | null> {
    let offset = known && known.size <= size ? known.size : 0;
    let restarted = false;
    const fd = openSync(file, "r");
    try {
      while (offset < size || offset === 0) {
        const length = Math.min(this.partBytes, size - offset);
        const data = new Uint8Array(length);
        if (length > 0) readSync(fd, data, 0, length, offset);
        const result = await this.options.put(`native/${this.appendKey(path)}`, offset, data);
        if (result.status === 409 && result.size !== undefined && !restarted) {
          // The store has a different size: continue at the end of the store, or start again if it is longer.
          restarted = true;
          offset = result.size <= size ? result.size : 0;
          if (offset === size && size > 0) break;
          continue;
        }
        if (!this.accepted(result, path)) return null;
        offset += length;
        if (length === 0) break;
      }
    } finally {
      closeSync(fd);
    }
    return { size };
  }

  /** Send a file as an object when its content changed. Returns the new state, or null when the mirror must stop now. */
  private async object(file: string, known: FileState | undefined): Promise<Omit<FileState, "mtimeMs"> | null> {
    const content = readFileSync(file);
    const hash = createHash("sha256").update(content).digest("hex");
    if (known?.hash === hash) return { size: content.length, hash };
    let offset = 0;
    do {
      const data = content.subarray(offset, offset + this.partBytes);
      const result = await this.options.put(`objects/${hash}`, offset, data, offset === 0 ? content.length : undefined);
      if (result.status === 409 && offset !== 0) {
        offset = 0;
        continue;
      }
      if (!this.accepted(result, `objects/${hash}`)) return null;
      offset += data.length;
    } while (offset < content.length);
    return { size: content.length, hash };
  }

  /** The key path of a `.jsonl` file, with the prefix. */
  private appendKey(path: string): string {
    const prefix = this.options.prefix?.();
    return prefix ? `${prefix}/${path}` : path;
  }

  private accepted(result: PutResult, key: string): boolean {
    if (result.status >= 200 && result.status < 300) return true;
    if (result.status === 501) {
      this.disabled = true;
      this.log("the control plane keeps no session files; the native mirror is off");
      return false;
    }
    throw new Error(`the control plane answered ${result.status} for ${key}`);
  }

  private save(): void {
    const temp = `${this.options.statePath}.new`;
    writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(temp, this.options.statePath);
  }
}
