/**
 * "sand cp" through the file API of the backend (the control plane for a cloud sandbox), not through sand-link.
 *
 * sand-link finds a sandbox through the public discovery of iroh (a DNS TXT record that the sandbox publishes at
 * dns.iroh.link) and its public relays. A sandbox whose egress is not open cannot reach them: it publishes no record,
 * and the local `sand-link put` fails with "Service 'dns' failed ... Failed to resolve TXT record". The egress of the
 * sandbox stays as it is: the copy goes as one tar archive through `putFile` or `getFile` and a short shell script
 * in the sandbox, with the rules of sand-link (link/src/transfer.rs):
 *
 * - The target is `dest/<name>` when `dest` is a folder, else `dest`, whose folder must exist.
 * - A folder never replaces a path; nothing replaces a folder; a file replaces a file.
 * - The copy is unpacked into a new folder next to the target, then moved there with one rename: a failed copy never
 *   leaves part of a copy at the target.
 * - A copy to the sandbox keeps links as links; a copy to this computer does not write links or special files (it
 *   counts them in `skipped`).
 *
 * The archive is in memory on this computer and in the control plane: the path for files of a moderate size.
 */
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, utimesSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { EgressPolicy, ExecRequest, ExecResult } from "../contract/types.ts";
import { SandError } from "../contract/types.ts";
import { type LinkCopy, LinkUnreachableError } from "./link.ts";

/**
 * True: the egress of the sandbox is open (no egress in the spec is open). sand-link needs it: it finds the sandbox
 * through the public discovery of iroh (a DNS record at dns.iroh.link) and its public relays.
 */
export function egressOpen(record: { spec: { egress?: EgressPolicy } }): boolean {
  return (record.spec.egress?.mode ?? "open") === "open";
}

/** The part of the engine that a copy uses. */
export interface CopyEngine {
  exec(nameOrId: string, request: ExecRequest): Promise<ExecResult>;
  putFile(nameOrId: string, path: string, data: Uint8Array, mode?: number): Promise<void>;
  getFile(nameOrId: string, path: string): Promise<Uint8Array>;
}

export type Kind = "file" | "dir";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const BLOCK = 512;

/** A name of one path component (transfer.rs, valid_name). */
export function validName(name: string): boolean {
  return name !== "" && encoder.encode(name).length <= 255 && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
}

// ---- the tar format (POSIX ustar, with a pax header for a long path or link)

interface TarEntry {
  path: string;
  type: "file" | "dir" | "symlink" | "hardlink" | "other";
  mode: number;
  mtime: number;
  data: Uint8Array;
  link: string;
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, "0")}\0`;
}

function header(name: string, type: string, mode: number, size: number, mtime: number, link = ""): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const put = (offset: number, text: string, width: number) => block.set(encoder.encode(text).subarray(0, width), offset);
  put(0, name, 100);
  put(100, octal(mode & 0o7777, 8), 8);
  put(108, octal(0, 8), 8);
  put(116, octal(0, 8), 8);
  put(124, octal(size, 12), 12);
  put(136, octal(Math.max(0, Math.floor(mtime)), 12), 12);
  put(148, "        ", 8);
  put(156, type, 1);
  put(157, link, 100);
  put(257, "ustar\0", 6);
  put(263, "00", 2);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(148, `${sum.toString(8).padStart(6, "0")}\0 `, 8);
  return block;
}

/** A pax record: "<length> <key>=<value>\n", the length counts itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const base = encoder.encode(body).length;
  let length = base + String(base).length;
  // One more digit in the length can make the length one digit longer.
  while (base + String(length).length !== length) length = base + String(length).length;
  return `${length}${body}`;
}

function padded(data: Uint8Array): Uint8Array[] {
  const rest = data.length % BLOCK;
  return rest === 0 ? [data] : [data, new Uint8Array(BLOCK - rest)];
}

/** The blocks of one entry; a pax header first when the path or the link does not fit ustar. */
function entryBlocks(entry: TarEntry): Uint8Array[] {
  const type = { file: "0", dir: "5", symlink: "2", hardlink: "1", other: "0" }[entry.type];
  const blocks: Uint8Array[] = [];
  const long = (text: string) => encoder.encode(text).length > 100 || /[^\x20-\x7e]/.test(text);
  let pax = "";
  if (long(entry.path)) pax += paxRecord("path", entry.path);
  if (entry.link && long(entry.link)) pax += paxRecord("linkpath", entry.link);
  if (pax) {
    const data = encoder.encode(pax);
    blocks.push(header("././@PaxHeader", "x", 0o644, data.length, entry.mtime), ...padded(data));
  }
  const size = entry.type === "file" ? entry.data.length : 0;
  blocks.push(header(entry.path.slice(0, 100), type, entry.mode, size, entry.mtime, entry.link.slice(0, 100)));
  if (size > 0) blocks.push(...padded(entry.data));
  return blocks;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export interface Packed {
  name: string;
  kind: Kind;
  archive: Uint8Array;
  /** The files, folders and links in the archive. */
  entries: number;
  /** The special files that the archive does not have (a socket, a device). */
  skipped: number;
}

/** Pack a local file or folder as a tar archive with the top entry `basename(source)`. Links stay links. */
export function packLocal(source: string, platform: string = process.platform): Packed {
  const full = resolve(source);
  const name = basename(full);
  if (!validName(name)) throw new SandError("invalid", `the name "${name}" cannot be copied`);
  let top;
  try {
    top = statSync(full);
  } catch {
    throw new SandError("not_found", `cannot read ${full}`);
  }
  if (!top.isFile() && !top.isDirectory()) throw new SandError("invalid", `${full} is not a file or a folder`);
  const kind: Kind = top.isDirectory() ? "dir" : "file";
  const parts: Uint8Array[] = [];
  let entries = 0;
  let skipped = 0;
  // Windows has no Unix mode: a file is 0644, a folder 0755.
  const modeOf = (stat: { mode: number; isDirectory(): boolean }) => (platform === "win32" ? (stat.isDirectory() ? 0o755 : 0o644) : stat.mode & 0o7777);
  const add = (path: string, archivePath: string, follow: boolean) => {
    const stat = follow ? statSync(path) : lstatSync(path);
    const mtime = stat.mtimeMs / 1000;
    if (stat.isSymbolicLink()) {
      parts.push(...entryBlocks({ path: archivePath, type: "symlink", mode: 0o777, mtime, data: new Uint8Array(), link: readlinkSync(path) }));
      entries += 1;
    } else if (stat.isDirectory()) {
      parts.push(...entryBlocks({ path: `${archivePath}/`, type: "dir", mode: modeOf(stat), mtime, data: new Uint8Array(), link: "" }));
      entries += 1;
      for (const child of readdirSync(path).sort()) add(join(path, child), `${archivePath}/${child}`, false);
    } else if (stat.isFile()) {
      parts.push(...entryBlocks({ path: archivePath, type: "file", mode: modeOf(stat), mtime, data: new Uint8Array(readFileSync(path)), link: "" }));
      entries += 1;
    } else {
      skipped += 1;
    }
  };
  // The top path itself is followed (transfer.rs, kind_of); the entries below it are not.
  add(full, name, true);
  parts.push(new Uint8Array(BLOCK * 2));
  return { name, kind, archive: concat(parts), entries, skipped };
}

function readOctal(field: Uint8Array): number {
  // The base-256 form of a large number (GNU): the first byte has the high bit.
  if (field[0]! & 0x80) {
    let value = field[0]! & 0x7f;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const text = decoder.decode(field).replace(/\0.*$/s, "").trim();
  return text === "" ? 0 : Number.parseInt(text, 8);
}

function readText(field: Uint8Array): string {
  const end = field.indexOf(0);
  return decoder.decode(end === -1 ? field : field.subarray(0, end));
}

/** Read a tar archive (ustar, pax, and the long names of GNU tar). */
export function readTar(archive: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let nextPath: string | undefined;
  let nextLink: string | undefined;
  let nextSize: number | undefined;
  let ended = false;
  while (offset + BLOCK <= archive.length) {
    const block = archive.subarray(offset, offset + BLOCK);
    if (block.every((byte) => byte === 0)) {
      ended = true;
      break;
    }
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : block[i]!;
    if (sum !== readOctal(block.subarray(148, 156))) throw new SandError("backend", "the archive is not valid (a header has a wrong checksum)");
    const type = String.fromCharCode(block[156]!);
    const size = nextSize ?? readOctal(block.subarray(124, 136));
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) throw new SandError("backend", "the archive is not complete");
    const data = archive.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "x") {
      for (const [key, value] of paxRecords(data)) {
        if (key === "path") nextPath = value;
        else if (key === "linkpath") nextLink = value;
        else if (key === "size") nextSize = Number(value);
      }
      continue;
    }
    if (type === "g") continue;
    if (type === "L") {
      nextPath = readText(data);
      continue;
    }
    if (type === "K") {
      nextLink = readText(data);
      continue;
    }
    const prefix = decoder.decode(block.subarray(257, 263)).startsWith("ustar") ? readText(block.subarray(345, 500)) : "";
    const name = readText(block.subarray(0, 100));
    const path = nextPath ?? (prefix ? `${prefix}/${name}` : name);
    const link = nextLink ?? readText(block.subarray(157, 257));
    nextPath = nextLink = nextSize = undefined;
    const kind = type === "0" || type === "\0" || type === "7" ? "file" : type === "5" ? "dir" : type === "2" ? "symlink" : type === "1" ? "hardlink" : "other";
    entries.push({ path, type: kind, mode: readOctal(block.subarray(100, 108)), mtime: readOctal(block.subarray(136, 148)), data, link });
  }
  if (!ended) throw new SandError("backend", "the archive is not complete");
  return entries;
}

function paxRecords(data: Uint8Array): [string, string][] {
  const records: [string, string][] = [];
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(decoder.decode(data.subarray(offset, space)));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = decoder.decode(data.subarray(space + 1, offset + length - 1));
    const equal = record.indexOf("=");
    if (equal > 0) records.push([record.slice(0, equal), record.slice(equal + 1)]);
    offset += length;
  }
  return records;
}

/** The parts of an entry path, below the top entry `name` (transfer.rs, check_entry_path). */
function entryParts(path: string, name: string): string[] {
  const parts = path.split("/").filter((part, index) => part !== "" && !(part === "." && index === 0));
  if (parts.length === 0) throw new SandError("backend", "the archive has an entry with no name");
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("\\") || /^[A-Za-z]:$/.test(part)) throw new SandError("backend", `the archive has an entry with an unsafe path: ${path}`);
  }
  if (path.startsWith("/")) throw new SandError("backend", `the archive has an entry with an unsafe path: ${path}`);
  if (parts[0] !== name) throw new SandError("backend", `the archive has an entry outside "${name}": ${path}`);
  return parts;
}

/**
 * The final local path of a copy (transfer.rs, target): in `dest` when `dest` is a folder, else `dest`. A folder never
 * replaces a path; nothing replaces a folder.
 */
export function localTarget(dest: string, name: string, kind: Kind): string {
  const isDir = (path: string) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  let path: string;
  if (isDir(dest)) path = join(dest, name);
  else {
    const parent = dirname(resolve(dest));
    if (!isDir(parent)) throw new SandError("invalid", `the folder ${parent} does not exist`);
    path = dest;
  }
  let existing;
  try {
    existing = lstatSync(path);
  } catch {
    return path;
  }
  if (existing.isDirectory()) throw new SandError("conflict", `${path} exists and is a folder; remove it first, or give a different target`);
  if (kind === "dir") throw new SandError("conflict", `${path} exists; remove it first, or give a different target`);
  return path;
}

/**
 * Unpack an archive into a new stage folder next to `target`, then move the top entry to `target` with one rename.
 * Links and special files are not written (counted in `skipped`).
 */
export function unpackLocal(archive: Uint8Array, name: string, kind: Kind, target: string, platform: string = process.platform): { entries: number; skipped: number } {
  const stage = join(dirname(resolve(target)), `.sand-cp-${process.pid}-${Date.now().toString(16)}`);
  mkdirSync(stage);
  try {
    let entries = 0;
    let skipped = 0;
    let top = false;
    const times: [string, number][] = [];
    for (const entry of readTar(archive)) {
      const parts = entryParts(entry.path, name);
      if (parts.length === 1) {
        if (top || (kind === "file" ? entry.type !== "file" : entry.type !== "dir")) throw new SandError("backend", `the top entry of the archive is not the expected ${kind}`);
        top = true;
      } else if (kind === "file" || !top) {
        throw new SandError("backend", `the archive has an entry outside "${name}": ${entry.path}`);
      }
      if (entry.type !== "file" && entry.type !== "dir") {
        skipped += 1;
        continue;
      }
      const path = join(stage, ...parts);
      if (!resolve(path).startsWith(resolve(stage) + sep)) throw new SandError("backend", `the archive has an entry outside the target: ${entry.path}`);
      if (entry.type === "dir") mkdirSync(path, { recursive: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        // "wx": an entry never writes over an earlier entry, nor through a link.
        const fd = openSync(path, "wx", platform === "win32" ? 0o644 : entry.mode & 0o777);
        try {
          let written = 0;
          while (written < entry.data.length) written += writeSync(fd, entry.data, written);
        } finally {
          closeSync(fd);
        }
      }
      times.push([path, entry.mtime]);
      entries += 1;
    }
    if (!top) throw new SandError("backend", `the archive does not have "${name}"`);
    // The times last: a file in a folder changes the time of the folder.
    for (const [path, mtime] of times.reverse()) utimesSync(path, mtime, mtime);
    renameSync(join(stage, name), target);
    return { entries, skipped };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

// ---- the scripts in the sandbox

/**
 * Unpack the uploaded archive ($4) with the top entry $2 (kind $3) to the target of $1 (transfer.rs, target and Stage).
 * Prints the target path. GNU tar keeps links as links.
 */
export const PUT_SCRIPT = `
dest=$1 name=$2 kind=$3 archive=$4
stage=
trap 'rm -f -- "$archive"; [ -n "$stage" ] && rm -rf -- "$stage"' EXIT
fail() { printf '%s\\n' "$*" >&2; exit 1; }
case $dest in /*) ;; *) fail "the path in the sandbox must be absolute: $dest" ;; esac
if [ -d "$dest" ]; then
  target=\${dest%/}/$name
else
  parent=$(dirname -- "$dest")
  [ -d "$parent" ] || fail "the folder $parent does not exist"
  target=$dest
fi
if [ -d "$target" ] && [ ! -L "$target" ]; then fail "$target exists and is a folder; remove it first, or give a different target"; fi
if [ "$kind" = dir ] && { [ -e "$target" ] || [ -L "$target" ]; }; then fail "$target exists; remove it first, or give a different target"; fi
stage=$(mktemp -d -- "$(dirname -- "$target")/.sand-cp-XXXXXX") || fail "cannot make a folder in $(dirname -- "$target")"
tar -xf "$archive" -C "$stage" --no-same-owner || fail "the archive did not unpack; the target did not change"
mv -fT -- "$stage/$name" "$target" || fail "cannot write $target"
printf '%s\\n' "$target"
`;

/**
 * Pack the path $1 into a new archive in /tmp. Prints the kind, the name and the archive path, one on each line. A
 * link at the path itself is followed (transfer.rs, kind_of): the archive then has the name of the link target, and
 * the reader renames its top entry.
 */
export const GET_SCRIPT = `
path=$1
fail() { printf '%s\\n' "$*" >&2; exit 1; }
case $path in /*) ;; *) fail "the path in the sandbox must be absolute: $path" ;; esac
if [ -d "$path" ]; then kind=dir; elif [ -f "$path" ]; then kind=file; elif [ -e "$path" ]; then fail "$path is not a file or a folder"; else fail "cannot read $path"; fi
real=$(readlink -f -- "$path") || fail "cannot read $path"
[ "$real" != / ] || fail "/ has no name; give a file or a folder"
out=$(mktemp /tmp/.sand-cp-XXXXXX) || fail "cannot make a file in /tmp"
tar -cf "$out" -C "$(dirname -- "$real")" -- "$(basename -- "$real")" || { rm -f -- "$out"; fail "cannot read $path"; }
chmod 600 -- "$out"
printf '%s\\n%s\\n%s\\n' "$kind" "$(basename -- "$real")" "$out"
`;

function scriptFailure(what: string, result: ExecResult): SandError {
  const reason = decoder.decode(result.stderr).trim().split("\n").pop() || `exit code ${result.exitCode}`;
  return new SandError(result.exitCode === 1 ? "invalid" : "backend", `${what}: ${reason}`);
}

/** Rename the top entry of an archive from `from` to `to` (a link at the path of a get). */
function renameTop(archive: Uint8Array, from: string, to: string): Uint8Array {
  if (from === to) return archive;
  const parts: Uint8Array[] = [];
  for (const entry of readTar(archive)) {
    const rest = entry.path === from || entry.path === `${from}/` ? entry.path.slice(from.length) : entry.path.startsWith(`${from}/`) ? entry.path.slice(from.length) : null;
    if (rest === null) throw new SandError("backend", `the archive has an entry outside "${from}": ${entry.path}`);
    parts.push(...entryBlocks({ ...entry, path: `${to}${rest}` }));
  }
  parts.push(new Uint8Array(BLOCK * 2));
  return concat(parts);
}

/** The copy of "sand cp" through the file API: the same results as sand-link (LinkCopy). */
export function fileApiCopy(engine: CopyEngine, sandbox: string, platform: string = process.platform) {
  const random = () => crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  return {
    async put(local: string, remote: string): Promise<LinkCopy> {
      const packed = packLocal(local, platform);
      const archive = `/tmp/.sand-cp-${random()}.tar`;
      await engine.putFile(sandbox, archive, packed.archive, 0o600);
      const result = await engine.exec(sandbox, { argv: ["sh", "-c", PUT_SCRIPT, "sh", remote, packed.name, packed.kind, archive], cwd: "/tmp", timeoutMs: 300_000 });
      if (result.exitCode !== 0) throw scriptFailure("the copy failed, and the target did not change", result);
      const path = decoder.decode(result.stdout).trim().split("\n").pop() || remote;
      return { kind: packed.kind, path, bytes: packed.archive.length, entries: packed.entries, skipped: packed.skipped };
    },
    async get(remote: string, local: string): Promise<LinkCopy> {
      const packed = await engine.exec(sandbox, { argv: ["sh", "-c", GET_SCRIPT, "sh", remote], cwd: "/tmp", timeoutMs: 300_000 });
      if (packed.exitCode !== 0) throw scriptFailure("the copy failed", packed);
      const [kindText, realName, archivePath] = decoder.decode(packed.stdout).trim().split("\n").slice(-3);
      const kind: Kind = kindText === "dir" ? "dir" : "file";
      if (!archivePath?.startsWith("/tmp/.sand-cp-") || !realName) throw new SandError("backend", "the copy failed: the sandbox gave no archive");
      let archive: Uint8Array;
      try {
        archive = await engine.getFile(sandbox, archivePath);
      } finally {
        await engine.exec(sandbox, { argv: ["rm", "-f", "--", archivePath], cwd: "/tmp", timeoutMs: 60_000 }).catch(() => undefined);
      }
      const name = remote.replace(/\/+$/, "").split("/").pop() || realName;
      if (!validName(name)) throw new SandError("invalid", `the name "${name}" cannot be copied`);
      const target = localTarget(local, name, kind);
      const { entries, skipped } = unpackLocal(renameTop(archive, realName, name), name, kind, target, platform);
      return { kind, path: target, bytes: archive.length, entries, skipped };
    },
  };
}

/** A copy in both directions: the stream protocol of sand-link (main.ts, streamFiles) or the file API (fileApiCopy). */
export interface FileCopy {
  put(local: string, remote: string): Promise<LinkCopy>;
  get(remote: string, local: string): Promise<LinkCopy>;
}

/**
 * The stream copy, and the file API when sand-link did not reach the sandbox (LinkUnreachableError: no byte went). A
 * new sandbox publishes the DNS record of its address a few seconds after its sand-link started, thus a copy right
 * after "sand new" can come before it. Each other error stays an error.
 */
export function withFileApiFallback(stream: FileCopy, files: () => FileCopy, onFallback: (error: LinkUnreachableError) => void = () => {}): FileCopy {
  const run = async (copy: (via: FileCopy) => Promise<LinkCopy>): Promise<LinkCopy> => {
    try {
      return await copy(stream);
    } catch (error) {
      if (!(error instanceof LinkUnreachableError)) throw error;
      onFallback(error);
      return copy(files());
    }
  };
  return {
    put: (local, remote) => run((via) => via.put(local, remote)),
    get: (remote, local) => run((via) => via.get(remote, local)),
  };
}
