/**
 * The files of a session that the control plane keeps outside the sandbox (docs/session-state.md). A lost sandbox
 * then does not lose them, and a restore puts them into a new sandbox.
 *
 * The key of a file is `<area>/<path>`, for example `native/.omp/agent/sessions/<folder>/<file>.jsonl`. The area
 * `native` holds the files of the harness that only grow, relative to the home folder of the sandbox. The area
 * `objects` holds files by their SHA-256: a file that changes in place becomes a new object. The area `sealed` holds
 * secret workspace files (for example `.env`) by the SHA-256 of their plain content; the control plane seals each one
 * with its seal key before the write (docs/session-state.md, section 4).
 *
 * Each file only grows: a write at the offset 0 starts the file again, and a write at a different offset must
 * be at the end of the file. A write at a wrong offset gets `FileOffsetConflict` with the size that the store has.
 * Thus a retry of the same write is safe, and the writer can continue after its own restart.
 */
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, rmSync, statSync, writeSync, ftruncateSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";

export interface SessionFile {
  /** The key: `<area>/<path>`. */
  key: string;
  size: number;
}

export interface SessionFileStore {
  /** Write `data` at `offset`. The offset 0 starts the file again. Returns the new size of the file. */
  write(sessionId: string, key: string, offset: number, data: Uint8Array): Promise<number>;
  /** All files of a session, sorted by key. */
  list(sessionId: string): Promise<SessionFile[]>;
  /** The bytes of one file, or null if the store does not have it. */
  read(sessionId: string, key: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Remove all files of a session. */
  remove(sessionId: string): Promise<void>;
}

/** A write at an offset that is not the end of the file. `size` is the size that the store has. */
export class FileOffsetConflict extends Error {
  constructor(readonly size: number) {
    super(`the file has ${size} bytes`);
  }
}

const SEGMENT = /^[A-Za-z0-9._@+=,~-]{1,200}$/;
const AREAS = new Set(["native", "objects", "sealed"]);

/**
 * True if `key` is `<area>/<path>` with a known area and only safe, relative path segments. The areas `objects` and
 * `sealed` have one segment: the SHA-256 of the content, in lowercase hex.
 */
export function validFileKey(key: string): boolean {
  if (key.length > 1024) return false;
  const parts = key.split("/");
  if (parts.length < 2 || parts.length > 16 || !AREAS.has(parts[0]!)) return false;
  if (parts[0] === "objects" || parts[0] === "sealed") return parts.length === 2 && /^[0-9a-f]{64}$/.test(parts[1]!);
  return parts.slice(1).every((part) => SEGMENT.test(part) && part !== "." && part !== "..");
}

function validSession(sessionId: string): void {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(sessionId)) throw new Error("the session ID has characters that are not permitted");
}

function check(sessionId: string, key: string): void {
  validSession(sessionId);
  if (!validFileKey(key)) throw new Error("the file key is not permitted");
}

/** A folder on the disk. For tests and for a service on one computer. */
export class DirSessionFiles implements SessionFileStore {
  constructor(private readonly root: string) {}

  private path(sessionId: string, key: string): string {
    return join(this.root, sessionId, ...key.split("/"));
  }

  async write(sessionId: string, key: string, offset: number, data: Uint8Array): Promise<number> {
    check(sessionId, key);
    const path = this.path(sessionId, key);
    const size = existsSync(path) ? statSync(path).size : 0;
    if (offset !== 0 && offset !== size) throw new FileOffsetConflict(size);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, offset === 0 ? "w" : "r+", 0o600);
    try {
      if (offset === 0) ftruncateSync(fd, 0);
      writeSync(fd, data, 0, data.length, offset);
    } finally {
      closeSync(fd);
    }
    return offset + data.length;
  }

  async list(sessionId: string): Promise<SessionFile[]> {
    validSession(sessionId);
    const base = join(this.root, sessionId);
    if (!existsSync(base)) return [];
    const files: SessionFile[] = [];
    for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const full = join(entry.parentPath, entry.name);
      files.push({ key: relative(base, full).split(sep).join("/"), size: statSync(full).size });
    }
    return files.sort((a, b) => a.key.localeCompare(b.key));
  }

  async read(sessionId: string, key: string): Promise<ReadableStream<Uint8Array> | null> {
    check(sessionId, key);
    const file = Bun.file(this.path(sessionId, key));
    return (await file.exists()) ? (file.stream() as ReadableStream<Uint8Array>) : null;
  }

  async remove(sessionId: string): Promise<void> {
    validSession(sessionId);
    rmSync(join(this.root, sessionId), { recursive: true, force: true });
  }
}

/**
 * A container in Azure Blob Storage. Each file is an append blob: the offset condition of Azure makes the
 * "write only at the end" rule. The managed identity of the service signs in; the account has no keys.
 */
export class BlobSessionFiles implements SessionFileStore {
  private container: import("@azure/storage-blob").ContainerClient | undefined;

  constructor(private readonly options: { account: string; container: string }) {}

  private async client() {
    if (this.container) return this.container;
    // The imports are here, thus a service with no file store does not load the Azure SDK.
    const { BlobServiceClient } = await import("@azure/storage-blob");
    const { DefaultAzureCredential } = await import("@azure/identity");
    const url = `https://${this.options.account}.blob.core.windows.net`;
    return (this.container = new BlobServiceClient(url, new DefaultAzureCredential()).getContainerClient(this.options.container));
  }

  async write(sessionId: string, key: string, offset: number, data: Uint8Array): Promise<number> {
    check(sessionId, key);
    const blob = (await this.client()).getAppendBlobClient(`${sessionId}/${key}`);
    if (offset === 0) {
      await blob.create();
    }
    if (data.length === 0) return offset;
    try {
      await blob.appendBlock(data, data.length, { conditions: { appendPosition: offset } });
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 412) {
        const size = await blob.getProperties().then((p) => p.contentLength ?? 0, () => 0);
        throw new FileOffsetConflict(size);
      }
      throw error;
    }
    return offset + data.length;
  }

  async list(sessionId: string): Promise<SessionFile[]> {
    validSession(sessionId);
    const files: SessionFile[] = [];
    for await (const item of (await this.client()).listBlobsFlat({ prefix: `${sessionId}/` })) {
      files.push({ key: item.name.slice(sessionId.length + 1), size: item.properties.contentLength ?? 0 });
    }
    return files.sort((a, b) => a.key.localeCompare(b.key));
  }

  async read(sessionId: string, key: string): Promise<ReadableStream<Uint8Array> | null> {
    check(sessionId, key);
    try {
      const answer = await (await this.client()).getBlobClient(`${sessionId}/${key}`).download();
      if (!answer.readableStreamBody) return null;
      return Readable.toWeb(answer.readableStreamBody as Readable) as ReadableStream<Uint8Array>;
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null;
      throw error;
    }
  }

  async remove(sessionId: string): Promise<void> {
    validSession(sessionId);
    const container = await this.client();
    for await (const item of container.listBlobsFlat({ prefix: `${sessionId}/` })) {
      await container.getBlobClient(item.name).deleteIfExists();
    }
  }
}
