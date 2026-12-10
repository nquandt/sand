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
