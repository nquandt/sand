/**
 * The local registry of a sandbox (docs/docker-design.md, "The local registry of the sandbox"): a read-only OCI
 * distribution API that the broker serves to the BuildKit builder of its sandbox, from the images of the engine in the
 * namespace of the sandbox (`sand.invalid/<sandbox>/<name>`, images.ts). The builder has it as the first mirror of the
 * registry hosts of REGISTRY_MIRRORS (builder.ts), so `FROM mybase` finds the image that `docker build -t mybase`,
 * `docker tag` or `docker load` made in this sandbox, as on a laptop; a name that the sandbox does not have gets 404,
 * and buildkitd goes on to the registry of the name.
 *
 * - Only the builder of the sandbox: a request from another address gets 403 (the address of the container
 *   `sand-builder-<sandbox>` with the label `sand.builder=<sandbox>`, on the sandbox network, from the engine).
 * - Only the namespace of the sandbox: a tag resolves to `sand.invalid/<sandbox>/<name>:<tag>` and nothing else (no
 *   shared name, no name of another sandbox, no reserved name), and the image must have that exact tag.
 * - Read only: GET and HEAD of `/v2/`, of a manifest (by tag, or by a digest that it served) and of a blob that it
 *   served. The registry reads only the engine: it makes no request to the network.
 * - The content: one `docker save` (`GET /images/{name}/get`, an OCI layout since Docker Engine 25) per image ID, kept
 *   in a cache folder (`blobs/sha256/<hex>`, each blob checked against its digest), so a request is not a new save.
 *   The cache has a cap; the least recently used images go first. A new start of the broker empties it.
 *
 * The file uses only Bun, the built-in modules, images.ts and builder.ts, thus it compiles with broker.ts.
 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { builderName, LABEL_BUILDER } from "./builder.ts";
import { isReserved, namespaceOf, parseImageName, sandboxImage } from "./images.ts";

/** The port of the local registry (the broker of the Docker backend; the Docker host on Azure). */
export const REGISTRY_PORT = 5000;
/** The default cap of the cache of the local registry (MB). */
export const REGISTRY_CACHE_MB = 8192;
/** The largest index.json, manifest or config that the registry reads whole. */
const MAX_JSON = 4 * 1024 * 1024;

const MEDIA_INDEX = "application/vnd.oci.image.index.v1+json";
const MEDIA_MANIFEST = "application/vnd.oci.image.manifest.v1+json";

/** A request path of the distribution API. */
export type RegistryPath =
  | { kind: "base" }
  | { kind: "manifest" | "blob"; name: string; reference: string };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TAG = /^\w[\w.-]{0,127}$/;

/** Parse the path of a request. Null: not a path of the API that the local registry serves. */
export function parseRegistryPath(pathname: string): RegistryPath | null {
  if (pathname === "/v2/" || pathname === "/v2") return { kind: "base" };
  const match = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(pathname);
  if (!match) return null;
  const [, name, kind, reference] = match as unknown as [string, string, string, string];
  if (kind === "blobs" && !DIGEST.test(reference)) return null;
  if (kind === "manifests" && !DIGEST.test(reference) && !TAG.test(reference)) return null;
  return { kind: kind === "blobs" ? "blob" : "manifest", name, reference };
}

/**
 * The engine name of a tag that the builder asks for: `<ns>/<name>:<tag>` in the namespace of the sandbox. `ns`: the
 * registry host of the name (the `ns` query parameter that buildkitd adds for a mirror; none: docker.io). Null: not a
 * name, a digest, a reserved name (`sand.invalid`, any `.invalid` host or path), or a name too long for the engine.
 */
export function localImageName(sandbox: string, ns: string | null, name: string, tag: string): string | null {
  const host = (ns ?? "docker.io").toLowerCase();
  const domain = host === "index.docker.io" || host === "registry-1.docker.io" ? "docker.io" : host;
  if (!TAG.test(tag) || /\.invalid(:|\/|$)/i.test(`${domain}/${name}`)) return null;
  const parsed = parseImageName(`${domain}/${name}:${tag}`);
  if (!parsed || parsed.digest !== undefined || isReserved(parsed) || parsed.domain.toLowerCase() !== domain) return null;
  return sandboxImage(sandbox, parsed);
}

/**
 * The namespace check: true if the engine image (its RepoTags) has the exact name `engineName`, and that name is in
 * the namespace of the sandbox.
 */
export function isOwnImage(sandbox: string, engineName: string, repoTags: unknown): boolean {
  if (!engineName.startsWith(namespaceOf(sandbox))) return false;
  return Array.isArray(repoTags) && repoTags.includes(engineName);
}

/** The engine: a Unix socket, or a TCP address. */
export interface RegistryEngine {
  path?: string;
  host?: string;
  port?: number;
}

function engineFetch(engine: RegistryEngine, path: string): Promise<Response> {
  const url = engine.path ? `http://docker${path}` : `http://${engine.host}:${engine.port}${path}`;
  return fetch(url, { ...(engine.path ? { unix: engine.path } : {}) } as RequestInit);
}

/** A descriptor of the OCI layout. */
interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
}

/** An image of the cache: its top descriptor (index.json) and its blobs. */
interface CachedImage {
  top: Descriptor;
  blobs: Map<string, number>;
  used: number;
}

/** Reads a stream in exact parts. */
class StreamReader {
  private chunks: Buffer[] = [];
  private length = 0;
  private done = false;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  private async fill(count: number): Promise<boolean> {
    while (this.length < count && !this.done) {
      const { value, done } = await this.reader.read();
      if (done) this.done = true;
      else if (value && value.length > 0) {
        this.chunks.push(Buffer.from(value.buffer, value.byteOffset, value.length));
        this.length += value.length;
      }
    }
    return this.length >= count;
  }

  /** Up to `count` bytes that are there now (after a read if none), or null at the end. */
  private async some(count: number): Promise<Buffer | null> {
    if (this.length === 0 && !(await this.fill(1))) return null;
    const first = this.chunks[0]!;
    if (first.length <= count) {
      this.chunks.shift();
      this.length -= first.length;
      return first;
    }
    this.chunks[0] = first.subarray(count);
    this.length -= count;
    return first.subarray(0, count);
  }

  /** Exactly `count` bytes, or null if the stream ends first. */
  async exact(count: number): Promise<Buffer | null> {
    if (!(await this.fill(count))) return null;
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    this.chunks = all.length > count ? [all.subarray(count)] : [];
    this.length = all.length - count;
    return all.subarray(0, count);
  }

  /** `count` bytes, in parts, to `sink`. False if the stream ends first. */
  async each(count: number, sink: (part: Buffer) => void | Promise<void>): Promise<boolean> {
    let left = count;
    while (left > 0) {
      const part = await this.some(left);
      if (part === null) return false;
      left -= part.length;
      await sink(part);
    }
    return true;
  }

  cancel(): void {
    this.reader.cancel().catch(() => {});
  }
}

/** The text of a tar header field (to the first NUL). */
function text(header: Buffer, offset: number, length: number): string {
  const field = header.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? length : end).toString("utf8");
}

/** The size of a tar header (octal, or base-256 for a large file). */
function tarSize(header: Buffer): number {
  if ((header[124]! & 0x80) !== 0) {
    let value = 0;
    for (let index = 125; index < 136; index++) value = value * 256 + header[index]!;
    return value;
  }
  const value = text(header, 124, 12).trim();
  return value === "" ? 0 : Number.parseInt(value, 8);
}

/** The `path` record of a PAX header, or null. */
function paxPath(data: Buffer): string | null {
  let offset = 0;
  let path: string | null = null;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number(data.subarray(offset, space).toString());
    if (!Number.isFinite(length) || length <= 0) break;
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0 && record.slice(0, equals) === "path") path = record.slice(equals + 1);
    offset += length;
  }
  return path;
}

export interface RegistryOptions {
  engine: RegistryEngine;
  sandbox: string;
  /** The sandbox network: the builder's address on it is the only client. */
  network: string;
  /** The cache folder (emptied at the start). */
  cacheDir: string;
  /** The cap of the cache, in bytes. */
  cacheBytes: number;
}

/** Why an image cannot be served (logged; the builder gets 404 and goes on to the registry of the name). */
class NotServed extends Error {}

/**
 * The local registry: the answers of the distribution API (`handle`) for the builder of one sandbox. The HTTP server is
 * startRegistry; the tests call `handle` with an address.
 */
export class LocalRegistry {
  private readonly images = new Map<string, CachedImage>();
  private readonly loading = new Map<string, Promise<CachedImage>>();
  private builderAddresses: Set<string> | null = null;

  constructor(private readonly options: RegistryOptions) {
    rmSync(options.cacheDir, { recursive: true, force: true });
    mkdirSync(join(options.cacheDir, "blobs", "sha256"), { recursive: true });
  }

  /** The addresses of the builder of the sandbox on the sandbox network (from the engine). */
  private async readBuilderAddresses(): Promise<Set<string>> {
    const { engine, sandbox, network } = this.options;
    const answer = await engineFetch(engine, `/containers/${encodeURIComponent(builderName(sandbox))}/json`);
    if (answer.status !== 200) return new Set();
    const container = (await answer.json()) as {
      Name?: string;
      Config?: { Labels?: Record<string, string> | null };
      NetworkSettings?: { Networks?: Record<string, { IPAddress?: string; GlobalIPv6Address?: string }> | null };
    };
    if (container.Name !== `/${builderName(sandbox)}` || container.Config?.Labels?.[LABEL_BUILDER] !== sandbox) return new Set();
    const on = container.NetworkSettings?.Networks?.[network];
    return new Set([on?.IPAddress, on?.GlobalIPv6Address].filter((address): address is string => !!address));
  }

  /** True if the address is the builder of the sandbox (read again from the engine when it is not known yet). */
  async isBuilder(address: string): Promise<boolean> {
    const from = address.replace(/^::ffff:/, "");
    if (!isIP(from)) return false;
    if (this.builderAddresses?.has(from)) return true;
    this.builderAddresses = await this.readBuilderAddresses();
    return this.builderAddresses.has(from);
  }

  /** The answer to a request from `address`. */
  async handle(request: Request, address: string): Promise<Response> {
    if (!(await this.isBuilder(address))) {
      return error(403, "DENIED", "the local registry of the sandbox answers only the BuildKit builder of the sandbox");
    }
    if (request.method !== "GET" && request.method !== "HEAD") return error(405, "UNSUPPORTED", "the local registry of the sandbox is read-only");
    const url = new URL(request.url);
    const path = parseRegistryPath(url.pathname);
    if (!path) return error(404, "NAME_UNKNOWN", "not found");
    if (path.kind === "base") return new Response("{}", { headers: { "content-type": "application/json", "docker-distribution-api-version": "registry/2.0" } });
    const head = request.method === "HEAD";
    if (DIGEST.test(path.reference)) {
      const size = this.blobSize(path.reference);
      if (size === null) return error(404, path.kind === "blob" ? "BLOB_UNKNOWN" : "MANIFEST_UNKNOWN", "not in the local registry of the sandbox");
      if (path.kind === "manifest") {
        const body = Buffer.from(await Bun.file(this.blobPath(path.reference)).arrayBuffer());
        return this.content(body, mediaTypeOf(body), path.reference, head);
      }
      return this.blob(path.reference, size, request.headers.get("range"), head);
    }
    if (path.kind !== "manifest") return error(404, "BLOB_UNKNOWN", "not found");
    const name = localImageName(this.options.sandbox, url.searchParams.get("ns"), path.name, path.reference);
    if (!name) return error(404, "MANIFEST_UNKNOWN", "not an image of the sandbox");
    let image: CachedImage | null;
    try {
      image = await this.image(name);
    } catch (failure) {
      console.error(`sand-docker-broker: the local registry cannot serve ${name.slice(namespaceOf(this.options.sandbox).length)}: ${(failure as Error).message}`);
      image = null;
    }
    if (!image) return error(404, "MANIFEST_UNKNOWN", "not an image of the sandbox");
    const body = Buffer.from(await Bun.file(this.blobPath(image.top.digest)).arrayBuffer());
    return this.content(body, image.top.mediaType, image.top.digest, head);
  }

  private content(body: Buffer, mediaType: string, digest: string, head: boolean): Response {
    const headers = { "content-type": mediaType, "docker-content-digest": digest, "content-length": String(body.length), "docker-distribution-api-version": "registry/2.0" };
    return new Response(head ? null : body, { headers });
  }

  private blob(digest: string, size: number, range: string | null, head: boolean): Response {
    const headers: Record<string, string> = { "content-type": "application/octet-stream", "docker-content-digest": digest, "accept-ranges": "bytes" };
    const file = Bun.file(this.blobPath(digest));
    const from = range ? /^bytes=(\d+)-$/.exec(range.trim()) : null;
    if (from && Number(from[1]) < size) {
      const start = Number(from[1]);
      headers["content-range"] = `bytes ${start}-${size - 1}/${size}`;
      headers["content-length"] = String(size - start);
      return new Response(head ? null : file.slice(start), { status: 206, headers });
    }
    headers["content-length"] = String(size);
    return new Response(head ? null : file, { headers });
  }

  private blobPath(digest: string): string {
    return join(this.options.cacheDir, "blobs", "sha256", digest.slice("sha256:".length));
  }

  /** The size of a blob of a cached image, or null. */
  private blobSize(digest: string): number | null {
    for (const image of this.images.values()) {
      const size = image.blobs.get(digest);
      if (size !== undefined) {
        image.used = Date.now();
        return size;
      }
    }
    return null;
  }

  /** The cached image of an engine name of the namespace, or null if the engine has no such image of the sandbox. */
  private async image(name: string): Promise<CachedImage | null> {
    const { engine, sandbox } = this.options;
    const answer = await engineFetch(engine, `/images/${encodeURIComponent(name)}/json`);
    if (answer.status === 404) return null;
    if (answer.status !== 200) throw new NotServed(`the engine answered ${answer.status}`);
    const found = (await answer.json()) as { Id?: string; RepoTags?: unknown };
    if (!isOwnImage(sandbox, name, found.RepoTags) || typeof found.Id !== "string") return null;
    const id = found.Id;
    const cached = this.images.get(id);
    if (cached) {
      cached.used = Date.now();
      return cached;
    }
    let pending = this.loading.get(id);
    if (!pending) {
      pending = this.save(id).finally(() => this.loading.delete(id));
      this.loading.set(id, pending);
    }
    return pending;
  }

  /** One `docker save` of the image ID into the cache. */
  private async save(id: string): Promise<CachedImage> {
    const answer = await engineFetch(this.options.engine, `/images/${encodeURIComponent(id)}/get`);
    if (answer.status !== 200 || !answer.body) throw new NotServed(`the save of the image answered ${answer.status}`);
    const reader = new StreamReader(answer.body.getReader() as ReadableStreamDefaultReader<Uint8Array>);
    const blobs = new Map<string, number>();
    let index: Buffer | null = null;
    let longName: string | null = null;
    try {
      for (;;) {
        const header = await reader.exact(512);
        if (header === null || header.every((byte) => byte === 0)) break;
        const size = tarSize(header);
        const type = String.fromCharCode(header[156]!);
        const prefix = text(header, 345, 155);
        const name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
        longName = null;
        const padding = (512 - (size % 512)) % 512;
        if (type === "x" || type === "L") {
          if (size > MAX_JSON) throw new NotServed("a long tar header");
          const data = await reader.exact(size + padding);
          if (data === null) throw new NotServed("the archive ended early");
          longName = type === "x" ? paxPath(data.subarray(0, size)) : text(data, 0, size);
          continue;
        }
        const blob = /^(?:\.\/)?blobs\/sha256\/([0-9a-f]{64})$/.exec(name);
        if ((type === "0" || type === "\0") && blob) {
          const digest = `sha256:${blob[1]}`;
          if (!blobs.has(digest)) await this.writeBlob(reader, digest, size);
          else if (!(await reader.each(size, () => {}))) throw new NotServed("the archive ended early");
          blobs.set(digest, size);
        } else if ((type === "0" || type === "\0") && /^(?:\.\/)?index\.json$/.test(name)) {
          if (size > MAX_JSON) throw new NotServed("index.json is too large");
          index = await reader.exact(size);
          if (index === null) throw new NotServed("the archive ended early");
        } else if (!(await reader.each(size, () => {}))) throw new NotServed("the archive ended early");
        if (padding > 0 && (await reader.exact(padding)) === null) throw new NotServed("the archive ended early");
      }
    } finally {
      reader.cancel();
    }
    if (!index) throw new NotServed("the save has no index.json (an engine older than Docker Engine 25)");
    const manifests = (JSON.parse(index.toString("utf8")) as { manifests?: Descriptor[] }).manifests ?? [];
    const top = manifests[0];
    if (!top || typeof top.digest !== "string" || !blobs.has(top.digest)) throw new NotServed("index.json names no image of the archive");
    const image: CachedImage = { top: { mediaType: top.mediaType || MEDIA_MANIFEST, digest: top.digest, size: top.size }, blobs, used: Date.now() };
    this.images.set(id, image);
    this.evict(id);
    return image;
  }

  /** A blob of the archive into the cache, checked against its digest. */
  private async writeBlob(reader: StreamReader, digest: string, size: number): Promise<void> {
    const target = this.blobPath(digest);
    const exists = (() => {
      try {
        return statSync(target).size === size;
      } catch {
        return false;
      }
    })();
    if (exists) {
      if (!(await reader.each(size, () => {}))) throw new NotServed("the archive ended early");
      return;
    }
    const temporary = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    const file = await open(temporary, "w");
    const hash = createHash("sha256");
    try {
      const complete = await reader.each(size, async (part) => {
        hash.update(part);
        await file.write(part);
      });
      if (!complete) throw new NotServed("the archive ended early");
    } finally {
      await file.close();
    }
    if (`sha256:${hash.digest("hex")}` !== digest) {
      rmSync(temporary, { force: true });
      throw new NotServed(`the blob ${digest} of the save does not have its digest`);
    }
    renameSync(temporary, target);
  }

  /** Above the cap: the least recently used images go (not `keep`), then the blobs of no image. */
  private evict(keep: string): void {
    const total = () => {
      const sizes = new Map<string, number>();
      for (const image of this.images.values()) for (const [digest, size] of image.blobs) sizes.set(digest, size);
      let sum = 0;
      for (const size of sizes.values()) sum += size;
      return { sizes, sum };
    };
    let { sum } = total();
    if (sum <= this.options.cacheBytes) return;
    const before = new Set(total().sizes.keys());
    const order = [...this.images.entries()].filter(([id]) => id !== keep).sort((a, b) => a[1].used - b[1].used);
    for (const [id] of order) {
      if (sum <= this.options.cacheBytes) break;
      this.images.delete(id);
      sum = total().sum;
    }
    const live = total().sizes;
    for (const digest of before) if (!live.has(digest)) rmSync(this.blobPath(digest), { force: true });
  }
}

/** The media type of a manifest blob: its `mediaType`, else an index if it has `manifests`. */
function mediaTypeOf(body: Buffer): string {
  try {
    const json = JSON.parse(body.toString("utf8")) as { mediaType?: unknown; manifests?: unknown };
    if (typeof json.mediaType === "string" && json.mediaType !== "") return json.mediaType;
    return Array.isArray(json.manifests) ? MEDIA_INDEX : MEDIA_MANIFEST;
  } catch {
    return MEDIA_MANIFEST;
  }
}

function error(status: number, code: string, message: string): Response {
  return Response.json({ errors: [{ code, message }] }, { status, headers: { "docker-distribution-api-version": "registry/2.0" } });
}

/**
 * The listen setting of the local registry (SAND_BROKER_REGISTRY_LISTEN): "<port>" (all addresses: the broker
 * container of the Docker backend, which is only on the sandbox network), "<host>:<port>", or "gateway:<port>" (the
 * gateway address of the sandbox network on the engine host: the broker of the Azure Docker host).
 */
export function parseRegistryListen(value: string): { host: string | "gateway"; port: number } {
  const match = /^(?:(.+):)?(\d{1,5})$/.exec(value.trim());
  const port = match ? Number(match[2]) : -1;
  if (!match || port > 65535) throw new Error(`SAND_BROKER_REGISTRY_LISTEN must be "<port>", "<host>:<port>" or "gateway:<port>": "${value}"`);
  return { host: match[1] ?? "0.0.0.0", port };
}

/** The IPv4 gateway of a network of the engine, or null. */
async function networkGateway(engine: RegistryEngine, network: string): Promise<string | null> {
  const answer = await engineFetch(engine, `/networks/${encodeURIComponent(network)}`);
  if (answer.status !== 200) return null;
  const found = (await answer.json()) as { IPAM?: { Config?: { Gateway?: string }[] | null } };
  return (found.IPAM?.Config ?? []).map((config) => config.Gateway).find((gateway) => !!gateway && isIP(gateway) === 4) ?? null;
}

/**
 * Start the local registry. `listen`: SAND_BROKER_REGISTRY_LISTEN. `address`: the address that the builder uses
 * (SAND_BROKER_REGISTRY_ADDRESS); default the host that it listens on, with its port. The answer has the address.
 */
export async function startRegistry(options: RegistryOptions, listen: string, address?: string): Promise<{ address: string; close: () => void }> {
  const setting = parseRegistryListen(listen);
  let hostname = setting.host;
  if (hostname === "gateway") {
    const gateway = await networkGateway(options.engine, options.network);
    if (!gateway) throw new Error(`the network ${options.network} has no IPv4 gateway`);
    hostname = gateway;
  }
  const registry = new LocalRegistry(options);
  const server = Bun.serve({
    hostname,
    port: setting.port,
    idleTimeout: 0,
    fetch: (request, server) => registry.handle(request, server.requestIP(request)?.address ?? ""),
    error: (failure) => error(500, "UNKNOWN", `sand broker: ${failure.message}`),
  });
  if (!address && hostname === "0.0.0.0") throw new Error("SAND_BROKER_REGISTRY_ADDRESS is required with a listen on all addresses");
  return { address: address || `${hostname}:${server.port}`, close: () => server.stop(true) };
}
