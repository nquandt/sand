/**
 * The image names of a sandbox (docs/docker-design.md, "Image names"). The engine is shared: on the Docker backend
 * all the sandboxes of a computer use one engine. A name that a sandbox writes (`docker build -t`, `docker tag`,
 * `docker commit`, `docker import`) goes into the namespace of the sandbox in the engine:
 *
 *   myapp:1                  -> sand.invalid/<sandbox>/myapp:1
 *   ghcr.io/org/app:1        -> sand.invalid/<sandbox>/ghcr.io/org/app:1
 *   localhost:5000/app:1     -> sand.invalid/<sandbox>/localhost__5000/app:1
 *
 * A name that the sandbox reads (run, inspect, tag source, save, remove) is the name in its namespace if that exists,
 * else the shared name. Only a pull writes a shared name, with the content of the registry for that name. Thus no
 * sandbox can put an image under a name that another sandbox runs or builds FROM.
 *
 * `sand.invalid`: the domain `.invalid` never resolves (RFC 6761), so no pull can write a name in a namespace.
 *
 * The file uses only the built-in modules, thus it compiles with broker.ts and no other file of sand.
 */

import { Transform } from "node:stream";

/** The registry domain of the namespaces. A name under it is the broker's: the agent cannot give one. */
export const IMAGE_DOMAIN = "sand.invalid";

/** A reference as the engine reads it (distribution/reference, ParseNormalizedNamed). */
export interface ImageName {
  /** "docker.io" for a name with no domain. */
  domain: string;
  /** "library/alpine" for "alpine". */
  path: string;
  tag?: string;
  digest?: string;
}

const PATH_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const DOMAIN = /^(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9])(?:\.(?:[a-zA-Z0-9]|[a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]))*(?::\d+)?$/;
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9A-Fa-f]{32,}$/;
/** The longest name (with no tag) that the engine takes. */
const MAX_NAME = 255;

/** Parse a reference. Null: not a name (an image ID, or a reference that the engine refuses). */
export function parseImageName(ref: string): ImageName | null {
  if (ref === "" || /^[a-f0-9]{64}$/.test(ref) || /^sha256:/.test(ref)) return null;
  let rest = ref;
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) return null;
  }
  let tag: string | undefined;
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!TAG.test(tag)) return null;
  }
  const slash = rest.indexOf("/");
  const first = slash < 0 ? "" : rest.slice(0, slash);
  // As splitDockerDomain: the first component is a domain if it has "." or ":", is "localhost", or has a capital.
  const hasDomain = slash >= 0 && (/[.:]/.test(first) || first === "localhost" || first.toLowerCase() !== first);
  let domain = hasDomain ? first : "docker.io";
  let path = hasDomain ? rest.slice(slash + 1) : rest;
  if (hasDomain && !DOMAIN.test(domain)) return null;
  if (domain === "index.docker.io") domain = "docker.io";
  if (domain === "docker.io" && !path.includes("/")) path = `library/${path}`;
  if (path === "" || !path.split("/").every((part) => PATH_COMPONENT.test(part))) return null;
  if (domain.length + 1 + path.length > MAX_NAME) return null;
  return { domain, path, ...(tag !== undefined ? { tag } : {}), ...(digest !== undefined ? { digest } : {}) };
}

/** The short name, as the engine shows it: "alpine", "user/app", "ghcr.io/org/app" (no tag). */
export function familiarName(name: ImageName): string {
  if (name.domain !== "docker.io") return `${name.domain}/${name.path}`;
  return name.path.startsWith("library/") && name.path.split("/").length === 2 ? name.path.slice("library/".length) : name.path;
}

/** The namespace of a sandbox: `sand.invalid/<sandbox>/`. A sandbox ID that is not a path component is hex. */
export function namespaceOf(sandbox: string): string {
  const id = PATH_COMPONENT.test(sandbox) ? sandbox : `x${Buffer.from(sandbox).toString("hex")}`;
  return `${IMAGE_DOMAIN}/${id}/`;
}

/** True if the name is under IMAGE_DOMAIN: a name of the broker, not of the agent. */
export function isReserved(name: ImageName): boolean {
  return name.domain.toLowerCase() === IMAGE_DOMAIN;
}

/**
 * The engine repository of a name of the sandbox (no tag). A domain keeps its place as the first component, in lower
 * case, with ":" as "__" (a path component cannot have ":"). Null: the name is too long for the engine.
 */
export function sandboxRepository(sandbox: string, name: ImageName): string | null {
  const short = familiarName(name);
  const repository = name.domain === "docker.io" ? short : `${name.domain.toLowerCase().replace(":", "__")}/${name.path}`;
  const full = `${namespaceOf(sandbox)}${repository}`;
  return full.length > MAX_NAME ? null : full;
}

/** The engine name ("<repository>:<tag>") of a name of the sandbox. The default tag is "latest". */
export function sandboxImage(sandbox: string, name: ImageName): string | null {
  const repository = sandboxRepository(sandbox, name);
  return repository ? `${repository}:${name.tag ?? "latest"}` : null;
}

/**
 * The name that the sandbox sees for an engine name (a repository, "<repository>:<tag>" or "<repository>@<digest>"):
 * its own namespace goes; a shared name stays. Null: a name in the namespace of another sandbox.
 */
export function visibleImage(sandbox: string, engine: string): string | null {
  if (!engine.startsWith(`${IMAGE_DOMAIN}/`)) return engine;
  const prefix = namespaceOf(sandbox);
  if (!engine.startsWith(prefix)) return null;
  const rest = engine.slice(prefix.length);
  const slash = rest.indexOf("/");
  // The domain of a name with a port: "localhost__5000/app" is "localhost:5000/app".
  if (slash > 0 && rest.slice(0, slash).includes("__") && /[.]|^localhost__/.test(rest.slice(0, slash))) {
    return `${rest.slice(0, slash).replace("__", ":")}${rest.slice(slash)}`;
  }
  return rest;
}

/** The tags of an image (RepoTags, RepoDigests) as the sandbox sees them: the names of other sandboxes go. */
export function visibleImages(sandbox: string, names: unknown): string[] | unknown {
  if (!Array.isArray(names)) return names;
  return names.flatMap((name) => {
    if (typeof name !== "string") return [name];
    const visible = visibleImage(sandbox, name);
    return visible === null ? [] : [visible];
  });
}

/**
 * True if the answer of a piped request (no JSON answer of the broker, no upgrade) can show engine names: the JSON
 * messages of a build, a pull, an import, a push and a commit, the events, the history of an image and the disk use.
 * Not an archive (`/images/get`): its sizes would change. `path`: the path with no API version.
 */
export function streamsImageNames(path: string): boolean {
  if (path === "/build" || path === "/events" || path === "/commit" || path === "/system/df") return true;
  return path.startsWith("/images/") && path !== "/images/get" && !path.endsWith("/get");
}

/** The largest body with a Content-Length that the stream reads whole to change it; a larger one goes on as it is. */
const MAX_WHOLE_BODY = 16 * 1024 * 1024;

/**
 * Removes a fixed byte string from a stream, also when a chunk ends in its middle: the end of a chunk that can be the
 * start of the string waits for the next chunk.
 */
export class Remover {
  private carry: Buffer = Buffer.alloc(0);
  constructor(private readonly pattern: Buffer) {}

  /** The bytes that can go out now. */
  push(data: Buffer): Buffer {
    const all = this.carry.length > 0 ? Buffer.concat([this.carry, data]) : data;
    const parts: Buffer[] = [];
    let offset = 0;
    for (let at = all.indexOf(this.pattern, offset); at >= 0; at = all.indexOf(this.pattern, offset)) {
      parts.push(all.subarray(offset, at));
      offset = at + this.pattern.length;
    }
    let hold = 0;
    for (let length = Math.min(this.pattern.length - 1, all.length - offset); length > 0; length--) {
      if (all.subarray(all.length - length).equals(this.pattern.subarray(0, length))) {
        hold = length;
        break;
      }
    }
    parts.push(all.subarray(offset, all.length - hold));
    this.carry = Buffer.from(all.subarray(all.length - hold));
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  /** The bytes that waited (the stream ended). */
  end(): Buffer {
    const rest = this.carry;
    this.carry = Buffer.alloc(0);
    return rest;
  }
}

/**
 * The body filter of the events stream (`GET /events`): the engine writes one JSON object per line. A line goes on only
 * if `keep` takes it, then without the namespace of the sandbox (Remover). A line that is not JSON goes. The engine
 * already gets the label filter of the sandbox (broker.ts); this is the second check, on each event itself.
 */
export class LineFilter {
  private carry: Buffer = Buffer.alloc(0);
  private readonly remover: Remover;
  constructor(
    sandbox: string,
    private readonly keep: (message: Record<string, unknown>) => boolean,
  ) {
    this.remover = new Remover(Buffer.from(namespaceOf(sandbox)));
  }

  push(data: Buffer): Buffer {
    const all = this.carry.length > 0 ? Buffer.concat([this.carry, data]) : data;
    const last = all.lastIndexOf(0x0a);
    if (last < 0) {
      if (all.length > MAX_WHOLE_BODY) throw new Error("an event line is too long");
      this.carry = Buffer.from(all);
      return Buffer.alloc(0);
    }
    this.carry = Buffer.from(all.subarray(last + 1));
    const kept: Buffer[] = [];
    for (const line of all.subarray(0, last + 1).toString("utf8").split(/(?<=\n)/)) {
      if (this.kept(line)) kept.push(Buffer.from(line, "utf8"));
    }
    return Buffer.concat([this.remover.push(Buffer.concat(kept)), this.remover.end()]);
  }

  end(): Buffer {
    const rest = this.carry.toString("utf8");
    this.carry = Buffer.alloc(0);
    return this.kept(rest) ? Buffer.concat([this.remover.push(Buffer.from(rest, "utf8")), this.remover.end()]) : Buffer.alloc(0);
  }

  private kept(line: string): boolean {
    if (line.trim() === "") return line !== "";
    try {
      const message = JSON.parse(line) as unknown;
      return message !== null && typeof message === "object" && !Array.isArray(message) && this.keep(message as Record<string, unknown>);
    } catch {
      return false;
    }
  }
}

/** True for an event of an object of the sandbox: its actor has the label `sand.broker=<sandbox>` (broker.ts). */
export function ownEvent(sandbox: string, labelBroker: string): (message: Record<string, unknown>) => boolean {
  return (message) => {
    const actor = message.Actor as { Attributes?: Record<string, unknown> } | undefined;
    return actor?.Attributes?.[labelBroker] === sandbox;
  };
}

/**
 * The HTTP answer of the engine for a piped request, with the namespace of the sandbox (`sand.invalid/<sandbox>/`)
 * removed from the body: `Successfully tagged sand.invalid/<sandbox>/app:1` is `Successfully tagged app:1`. A chunked
 * body is decoded and coded again (a chunk can end anywhere, also in a chunk size); a body with a Content-Length is read
 * whole and gets its new length; a body up to the close is changed as it comes. The names of other sandboxes are not
 * changed (an answer of the engine that lists them is a JSON answer of the broker).
 */
export class NamespaceStream extends Transform {
  private readonly remover: Pick<Remover, "push" | "end">;
  private state: "head" | "chunk-size" | "chunk-data" | "chunk-end" | "length" | "close" | "rest" = "head";
  private buffer: Buffer = Buffer.alloc(0);
  /** The bytes of the current chunk not read yet, or of the body with a Content-Length. */
  private left = 0;
  private head = "";

  /** `keep`: optional, the events stream: only the lines that it takes go on (LineFilter). */
  constructor(sandbox: string, keep?: (message: Record<string, unknown>) => boolean) {
    super();
    this.remover = keep ? new LineFilter(sandbox, keep) : new Remover(Buffer.from(namespaceOf(sandbox)));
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
    if (this.state === "close") {
      const rest = this.remover.end();
      if (rest.length > 0) this.push(rest);
    } else {
      // An answer that ended early: its bytes go on as they are.
      if (this.state === "length") this.push(Buffer.from(this.head, "latin1"));
      if (this.buffer.length > 0) this.push(this.buffer);
    }
    this.buffer = Buffer.alloc(0);
    callback();
  }

  private chunkOut(data: Buffer): void {
    if (data.length > 0) this.push(Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from("\r\n")]));
  }

  private run(): void {
    for (;;) {
      switch (this.state) {
        case "head": {
          const end = this.buffer.indexOf("\r\n\r\n");
          if (end < 0) return;
          const head = this.buffer.subarray(0, end + 4).toString("latin1");
          this.buffer = this.buffer.subarray(end + 4);
          const status = Number(head.split(" ")[1]);
          const lines = head.slice(0, -4).split("\r\n");
          if (status >= 100 && status < 200) {
            this.push(Buffer.from(head, "latin1"));
            if (status === 101) this.state = "rest";
            continue;
          }
          const length = lines.find((line) => /^content-length:/i.test(line));
          if (lines.some((line) => /^transfer-encoding:\s*chunked/i.test(line))) {
            this.push(Buffer.from(head, "latin1"));
            this.state = "chunk-size";
          } else if (length !== undefined) {
            this.left = Number(length.slice(length.indexOf(":") + 1).trim());
            if (!(this.left > 0 && this.left <= MAX_WHOLE_BODY)) {
              this.push(Buffer.from(head, "latin1"));
              this.state = "rest";
              continue;
            }
            this.head = head;
            this.state = "length";
          } else {
            this.push(Buffer.from(head, "latin1"));
            this.state = /^HTTP\/1\.1 (204|304)/.test(head) ? "rest" : "close";
          }
          continue;
        }
        case "chunk-size": {
          const end = this.buffer.indexOf("\r\n");
          if (end < 0) return;
          const size = Number.parseInt(this.buffer.subarray(0, end).toString("latin1"), 16);
          if (Number.isNaN(size)) throw new Error("the engine sent a chunk with no size");
          if (size === 0) {
            this.chunkOut(this.remover.end());
            // The last chunk, the trailers and the end go on as they are.
            this.state = "rest";
            continue;
          }
          this.buffer = this.buffer.subarray(end + 2);
          this.left = size;
          this.state = "chunk-data";
          continue;
        }
        case "chunk-data": {
          if (this.buffer.length === 0) return;
          const data = this.buffer.subarray(0, this.left);
          this.buffer = this.buffer.subarray(data.length);
          this.left -= data.length;
          this.chunkOut(this.remover.push(data));
          if (this.left === 0) this.state = "chunk-end";
          continue;
        }
        case "chunk-end": {
          if (this.buffer.length < 2) return;
          this.buffer = this.buffer.subarray(2);
          this.state = "chunk-size";
          continue;
        }
        case "length": {
          if (this.buffer.length < this.left) return;
          const body = Buffer.concat([this.remover.push(this.buffer.subarray(0, this.left)), this.remover.end()]);
          const head = this.head.replace(/^(content-length:)[^\r]*/im, `$1 ${body.length}`);
          this.push(Buffer.concat([Buffer.from(head, "latin1"), body]));
          this.buffer = this.buffer.subarray(this.left);
          this.state = "rest";
          continue;
        }
        case "close": {
          if (this.buffer.length === 0) return;
          const out = this.remover.push(this.buffer);
          this.buffer = Buffer.alloc(0);
          if (out.length > 0) this.push(out);
          return;
        }
        case "rest": {
          if (this.buffer.length > 0) this.push(this.buffer);
          this.buffer = Buffer.alloc(0);
          return;
        }
      }
    }
  }
}
