/**
 * `docker load` in a sandbox (docs/docker-design.md, "BuildKit in a sandbox"): the archive names its own images, so the
 * broker rewrites the names before the engine reads them. The tar stream goes through as it comes; only the small
 * files with names are read whole and written again:
 *
 * - `manifest.json` (the Docker format): each `RepoTags` name goes into the namespace of the sandbox;
 * - `index.json` (the OCI format): the annotations `io.containerd.image.name` (the name) and
 *   `org.opencontainers.image.ref.name` (the tag, or a whole name) of each image;
 * - `repositories` (the old Docker format): dropped; the engine reads it only when there is no manifest.json.
 *
 * Refused: a compressed archive (decompress it first), a name under `sand.invalid` or a name that is not valid, an
 * entry at one of these names that is not a plain file, a second one, an absolute path or a `..` segment, a header
 * with a wrong checksum, GNU sparse files and a global header with a path. Long names (PAX `path`, GNU `L`) are read.
 *
 * The file uses only the built-in modules and images.ts, thus it compiles with broker.ts.
 */
import { Transform } from "node:stream";
import { isReserved, parseImageName, sandboxImage } from "./images.ts";

const BLOCK = 512;
/** The largest file with names that the broker reads whole. */
const MAX_NAMES_FILE = 16 * 1024 * 1024;
/** The largest PAX or GNU long-name header. */
const MAX_EXTENDED = 1024 * 1024;
const NAME_FILES = new Set(["manifest.json", "index.json", "repositories"]);
const ANNOTATION_NAME = "io.containerd.image.name";
const ANNOTATION_REF = "org.opencontainers.image.ref.name";

export class LoadRefusal extends Error {}

/** The name of a loaded image in the namespace of the sandbox. */
export function loadName(sandbox: string, name: string): string {
  const parsed = parseImageName(name);
  if (!parsed || parsed.digest !== undefined) throw new LoadRefusal(`the archive names the image "${name}": a sandbox loads only images with a name and a tag`);
  if (isReserved(parsed)) throw new LoadRefusal(`the archive names the image "${name}": a name under sand.invalid is not allowed`);
  const own = sandboxImage(sandbox, parsed);
  if (!own) throw new LoadRefusal(`the archive names the image "${name}": the name is too long`);
  return own;
}

/** The tag of a name ("app:1" -> "1"), as the OCI ref name of an image. */
function tagOf(name: string): string {
  return name.slice(name.lastIndexOf(":") + 1);
}

/** manifest.json with the names of the sandbox. */
export function rewriteManifest(sandbox: string, data: Buffer): Buffer {
  const manifest = JSON.parse(data.toString("utf8")) as unknown;
  if (!Array.isArray(manifest)) throw new LoadRefusal("manifest.json of the archive is not a list");
  for (const entry of manifest) {
    if (entry === null || typeof entry !== "object") continue;
    const image = entry as Record<string, unknown>;
    if (image.RepoTags === undefined || image.RepoTags === null) continue;
    if (!Array.isArray(image.RepoTags)) throw new LoadRefusal("RepoTags in manifest.json of the archive is not a list");
    image.RepoTags = image.RepoTags.map((name) => {
      if (typeof name !== "string") throw new LoadRefusal("a name in manifest.json of the archive is not a string");
      return loadName(sandbox, name);
    });
  }
  return Buffer.from(JSON.stringify(manifest));
}

/** index.json with the names of the sandbox. A ref name with no image name is a tag only when it is not a name. */
export function rewriteIndex(sandbox: string, data: Buffer): Buffer {
  const index = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
  if (index === null || typeof index !== "object" || Array.isArray(index)) throw new LoadRefusal("index.json of the archive is not an object");
  const manifests = index.manifests ?? [];
  if (!Array.isArray(manifests)) throw new LoadRefusal("manifests in index.json of the archive is not a list");
  for (const descriptor of manifests) {
    if (descriptor === null || typeof descriptor !== "object") continue;
    const annotations = (descriptor as Record<string, unknown>).annotations as Record<string, unknown> | undefined;
    if (!annotations || typeof annotations !== "object") continue;
    const name = annotations[ANNOTATION_NAME];
    const ref = annotations[ANNOTATION_REF];
    if (name !== undefined && typeof name !== "string") throw new LoadRefusal(`${ANNOTATION_NAME} in index.json of the archive is not a string`);
    if (ref !== undefined && typeof ref !== "string") throw new LoadRefusal(`${ANNOTATION_REF} in index.json of the archive is not a string`);
    // The engine names the image by the image name, else by the ref name (containerd: imageName of the import).
    const source = name || ref;
    if (!source) continue;
    const own = loadName(sandbox, source);
    annotations[ANNOTATION_NAME] = own;
    annotations[ANNOTATION_REF] = tagOf(own);
  }
  return Buffer.from(JSON.stringify(index));
}

function octal(field: Buffer): number {
  // GNU base-256 for large values.
  if (field[0]! & 0x80) {
    let value = field[0]! & 0x7f;
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!;
    return value;
  }
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new LoadRefusal("the archive has a header that is not valid");
  return Number.parseInt(text, 8);
}

function cString(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString("utf8");
}

function checksumOk(header: Buffer): boolean {
  const stored = octal(header.subarray(148, 156));
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsigned += byte;
    signed += byte > 127 ? byte - 256 : byte;
  }
  return stored === unsigned || stored === signed;
}

/** The records of a PAX header ("<length> <key>=<value>\n"). */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number(data.subarray(offset, space).toString("latin1"));
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) throw new LoadRefusal("the archive has a PAX header that is not valid");
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equal = record.indexOf("=");
    if (equal < 0) throw new LoadRefusal("the archive has a PAX header that is not valid");
    records.set(record.slice(0, equal), record.slice(equal + 1));
    offset += length;
  }
  return records;
}

/** The path of an entry as the engine reads it: no "./" at the start, no "/" at the end. Refused: absolute, "..". */
export function entryPath(raw: string): string {
  if (raw.startsWith("/")) throw new LoadRefusal(`the archive has an absolute path: ${raw}`);
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) throw new LoadRefusal(`the archive has a path with "..": ${raw}`);
  return parts.join("/");
}

/** A plain ustar header for a file with names (no PAX, no prefix), from the header of the archive. */
function nameHeader(original: Buffer, name: string, size: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  original.copy(header, 100, 100, 156); // mode, uid, gid, size, mtime, checksum: size and checksum below
  header.write(name, 0, "latin1");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  header[156] = 0x30; // "0": a regular file
  header.write("ustar\0", 257, "latin1");
  header.write("00", 263, "latin1");
  let sum = 0;
  header.fill(0x20, 148, 156);
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return header;
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

/**
 * The tar stream of `POST /images/load`, with the names of the sandbox. An error (LoadRefusal) ends the stream: the
 * engine gets an archive that is not whole, and loads nothing.
 */
export class LoadRewriter extends Transform {
  private buffer: Buffer = Buffer.alloc(0);
  private state: "start" | "header" | "data" | "extended" | "names" | "end" = "start";
  /** The bytes of the current entry not read yet (with the padding). */
  private left = 0;
  /** The headers (PAX "x", GNU "L" and "K") before the next entry, as they came. */
  private pending: Buffer[] = [];
  private pendingPath: string | undefined;
  /** The size of the next entry from a PAX header (a file of more than 8 GB). */
  private pendingSize: number | undefined;
  /** The current extended header: its type and data. */
  private extended: { type: string; data: Buffer[]; size: number } | null = null;
  /** The current file with names. */
  private names: { name: string; header: Buffer; size: number; data: Buffer[] } | null = null;
  private readonly seen = new Set<string>();

  constructor(private readonly sandbox: string) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.run();
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _flush(callback: (error?: Error | null) => void): void {
    const between = this.state === "header" || this.state === "start" || (this.state === "data" && this.left === 0);
    if (this.state !== "end" && !between) {
      return callback(new LoadRefusal("the archive ends in the middle of an entry"));
    }
    if (this.buffer.length > 0) this.push(this.buffer);
    callback();
  }

  private run(): void {
    for (;;) {
      switch (this.state) {
        case "start": {
          if (this.buffer.length < 6) return;
          const head = this.buffer;
          const compressed =
            (head[0] === 0x1f && head[1] === 0x8b) ||
            head.subarray(0, 3).toString("latin1") === "BZh" ||
            head.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) ||
            head.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
          if (compressed) throw new LoadRefusal("the archive is compressed: a sandbox loads only a plain tar (decompress it first, for example gunzip)");
          this.state = "header";
          continue;
        }
        case "header": {
          if (this.buffer.length < BLOCK) return;
          const header = Buffer.from(this.buffer.subarray(0, BLOCK));
          this.buffer = this.buffer.subarray(BLOCK);
          if (header.every((byte) => byte === 0)) {
            // The end of the archive: the rest goes on as it is.
            if (this.pending.length > 0) throw new LoadRefusal("the archive ends after an extended header");
            this.push(header);
            this.state = "end";
            continue;
          }
          if (!checksumOk(header)) throw new LoadRefusal("the archive is not a tar archive (a header has a wrong checksum)");
          this.entry(header);
          continue;
        }
        case "data": {
          if (this.left === 0) {
            this.state = "header";
            continue;
          }
          if (this.buffer.length === 0) return;
          const data = this.buffer.subarray(0, this.left);
          this.buffer = this.buffer.subarray(data.length);
          this.left -= data.length;
          this.push(Buffer.from(data));
          continue;
        }
        case "extended": {
          const extended = this.extended!;
          if (this.buffer.length < this.left) return;
          extended.data.push(Buffer.from(this.buffer.subarray(0, this.left)));
          this.buffer = this.buffer.subarray(this.left);
          this.left = 0;
          const data = Buffer.concat(extended.data);
          this.pending.push(data);
          const body = data.subarray(BLOCK, BLOCK + extended.size);
          if (extended.type === "x" || extended.type === "g") {
            const records = paxRecords(body);
            if ([...records.keys()].some((key) => key.startsWith("GNU.sparse"))) throw new LoadRefusal("the archive has a sparse file");
            if (extended.type === "g") {
              if (records.has("path") || records.has("linkpath") || records.has("size")) throw new LoadRefusal("the archive has a global header with a path or a size");
              // A global header goes on at once.
              this.push(data);
              this.pending.pop();
            } else if (records.has("path")) this.pendingPath = records.get("path");
            if (extended.type === "x" && records.has("size")) {
              const size = records.get("size")!;
              if (!/^\d+$/.test(size)) throw new LoadRefusal("the archive has a PAX size that is not valid");
              this.pendingSize = Number(size);
            }
          } else if (extended.type === "L") this.pendingPath = cString(body);
          this.extended = null;
          this.state = "header";
          continue;
        }
        case "names": {
          const names = this.names!;
          const total = names.size + padding(names.size);
          if (this.buffer.length < total) return;
          const data = this.buffer.subarray(0, names.size);
          this.buffer = this.buffer.subarray(total);
          this.names = null;
          this.state = "header";
          if (names.name === "repositories") continue;
          const changed = names.name === "manifest.json" ? rewriteManifest(this.sandbox, data) : rewriteIndex(this.sandbox, data);
          this.push(nameHeader(names.header, names.name, changed.length));
          this.push(changed);
          this.push(Buffer.alloc(padding(changed.length)));
          continue;
        }
        case "end": {
          if (this.buffer.length > 0) this.push(this.buffer);
          this.buffer = Buffer.alloc(0);
          return;
        }
      }
    }
  }

  /** One header (not the end): an extended header, a file with names, or another entry. */
  private entry(header: Buffer): void {
    const type = String.fromCharCode(header[156]!);
    const headerSize = octal(header.subarray(124, 136));
    if (type === "S") throw new LoadRefusal("the archive has a sparse file");
    if (type === "x" || type === "g" || type === "L" || type === "K") {
      if (headerSize > MAX_EXTENDED) throw new LoadRefusal("the archive has an extended header that is too large");
      this.extended = { type, data: [header], size: headerSize };
      this.left = headerSize + padding(headerSize);
      this.state = "extended";
      return;
    }
    const ustar = header.subarray(257, 263).toString("latin1") === "ustar\0";
    const short = cString(header.subarray(0, 100));
    const prefix = ustar ? cString(header.subarray(345, 500)) : "";
    const raw = this.pendingPath ?? (prefix ? `${prefix}/${short}` : short);
    const path = entryPath(raw);
    const size = this.pendingSize ?? headerSize;
    const extended = this.pending;
    this.pending = [];
    this.pendingPath = undefined;
    this.pendingSize = undefined;
    if (NAME_FILES.has(path)) {
      if (type !== "0" && type !== "\0") throw new LoadRefusal(`the archive has ${path} that is not a plain file`);
      if (this.seen.has(path)) throw new LoadRefusal(`the archive has ${path} twice`);
      if (size > MAX_NAMES_FILE) throw new LoadRefusal(`${path} of the archive is too large`);
      this.seen.add(path);
      // The extended headers of the file go: the new header has the short name and the new size.
      this.names = { name: path, header, size, data: [] };
      this.state = "names";
      return;
    }
    for (const data of extended) this.push(data);
    this.push(header);
    // A link, a directory, a device and a FIFO have no data for the engine (Go archive/tar), whatever their size says.
    const headerOnly = "123456".includes(type);
    if (headerOnly && size > 0) throw new LoadRefusal(`the archive has an entry of type "${type}" with data`);
    this.left = headerOnly ? 0 : size + padding(size);
    this.state = "data";
  }
}

/** The body of a request with a Content-Length: the stream ends after `length` bytes. */
export class LengthBody extends Transform {
  constructor(private left: number) {
    super();
    if (left === 0) this.push(null);
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.left > 0) {
      const part = chunk.subarray(0, this.left);
      this.left -= part.length;
      this.push(part);
      if (this.left === 0) this.push(null);
    }
    callback();
  }
}

/** The body of a request with chunked transfer encoding, decoded: the stream ends at the last chunk. */
export class ChunkedBody extends Transform {
  private buffer: Buffer = Buffer.alloc(0);
  private left = 0;
  private state: "size" | "data" | "end-of-chunk" | "done" = "size";

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.state === "done") return callback();
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (this.state === "size") {
        const end = this.buffer.indexOf("\r\n");
        if (end < 0) {
          if (this.buffer.length > 1024) return callback(new LoadRefusal("the body of the request has a chunk size that is not valid"));
          return callback();
        }
        const size = Number.parseInt(this.buffer.subarray(0, end).toString("latin1").split(";")[0]!.trim(), 16);
        if (Number.isNaN(size) || size < 0) return callback(new LoadRefusal("the body of the request has a chunk size that is not valid"));
        this.buffer = this.buffer.subarray(end + 2);
        if (size === 0) {
          this.state = "done";
          this.push(null);
          return callback();
        }
        this.left = size;
        this.state = "data";
      } else if (this.state === "data") {
        if (this.buffer.length === 0) return callback();
        const part = this.buffer.subarray(0, this.left);
        this.buffer = this.buffer.subarray(part.length);
        this.left -= part.length;
        this.push(Buffer.from(part));
        if (this.left === 0) this.state = "end-of-chunk";
      } else if (this.state === "end-of-chunk") {
        if (this.buffer.length < 2) return callback();
        this.buffer = this.buffer.subarray(2);
        this.state = "size";
      } else return callback();
    }
  }
}

/** Chunked transfer encoding: the size of the rewritten archive is not known before its end. */
export class ChunkEncoder extends Transform {
  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (chunk.length > 0) this.push(Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from("\r\n")]));
    callback();
  }

  override _flush(callback: (error?: Error | null) => void): void {
    this.push(Buffer.from("0\r\n\r\n"));
    callback();
  }
}
