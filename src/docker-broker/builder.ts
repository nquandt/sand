/**
 * The BuildKit builder of a sandbox (docs/docker-design.md, "BuildKit in a sandbox"). The broker makes one rootless
 * buildkitd container per sandbox, on the engine it uses, at the first request for it:
 *
 * - the engine name `sand-builder-<sandbox>`, a name that the agent cannot make (the agent's names get the prefix
 *   `sand-<sandbox>-`), with the label `sand.builder=<sandbox>` and no `sand.broker`: the agent does not list, stop,
 *   remove or exec into it. The agent names it `sand-builder` (the buildx builder `sand`:
 *   `docker-container://sand-builder`), and the broker allows on it only an inspect, the logs and an exec of exactly
 *   `buildctl dial-stdio`;
 * - on the sandbox network, with the proxy variables of the sandbox: the steps (`--oci-worker-net=host` is the network
 *   of the container) and the pulls of buildkitd go through the egress of the sandbox;
 * - the limits of the sandbox, no privilege, no added capability, and a seccomp profile of Sand: the default of the
 *   engine and the calls of the user, mount and network namespaces of rootless BuildKit (a new network namespace is
 *   empty: `RUN --network=none` and the `# syntax=` frontends);
 * - buildkitd with no insecure entitlements (it refuses `security.insecure` and `network.host`), and a garbage
 *   collection cap for its cache, in the volume `sand-builder-<sandbox>`;
 * - the local registry of the sandbox (registry.ts) as the first mirror of the registry hosts of `REGISTRY_MIRRORS`
 *   (a buildkitd.toml), so that `FROM <an image of this sandbox>` resolves as on a laptop.
 *
 * The file uses only the built-in modules and seccomp-default.ts, thus it compiles with broker.ts.
 */
import { createHash } from "node:crypto";
import { SECCOMP_DEFAULT } from "./seccomp-default.ts";

/** The name of the builder for the agent: `docker-container://sand-builder`. */
export const BUILDER_NAME = "sand-builder";
/** On the builder container and volume: the sandbox. */
export const LABEL_BUILDER = "sand.builder";
/** On the builder container: the hash of its settings. A change makes the container again (the volume stays). */
export const LABEL_BUILDER_CONFIG = "sand.builder.config";
/** The repository of the builder image on Docker Hub, and the path of its mirror in a registry of a deployment. */
export const BUILDKIT_REPOSITORY = "moby/buildkit";
/** The tag of the pinned image (the mirror gets the same tag, so that a registry cleanup by tag keeps it). */
export const BUILDKIT_TAG = "v0.35.2-rootless";
/** The digest of the index of BuildKit v0.35.2-rootless (2026-12-10). */
export const BUILDKIT_DIGEST = "sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585";
/**
 * BuildKit v0.35.2 (2026-12-10), the tag v0.35.2-rootless, by the digest of its index: the engine pulls and runs this
 * content only (a tag can move). SAND_BROKER_BUILDKIT_IMAGE can name another image, such as the mirror of a
 * deployment (`<registry>/moby/buildkit@<the same digest>`); this image on Docker Hub is then the fallback.
 */
export const BUILDKIT_IMAGE = `${BUILDKIT_REPOSITORY}@${BUILDKIT_DIGEST}`;
/**
 * The name of the preloaded builder image in the engine of an Azure Docker host (docs/docker-design.md, "The
 * preloaded builder image"). The base image has BUILDKIT_IMAGE (linux/amd64) as a `docker load` archive with this
 * name (the stage `buildkit-image` of images/base/Dockerfile; skopeo checks the digest). A `.invalid` registry: no
 * engine can pull a name there, and an agent cannot write it (its names go into the namespace of its sandbox).
 */
export const BUILDKIT_LOCAL_IMAGE = `sand-builder.invalid/${BUILDKIT_REPOSITORY}:${BUILDKIT_TAG}`;
/** The archive of the preloaded builder image in the base image (sand-docker-dial gives it to the broker). */
export const BUILDKIT_ARCHIVE = "/usr/local/lib/sand/buildkit-image.tar.gz";

/** An image by digest: `<registry host>[:port]/<path>@sha256:<64 hex>`, or a Docker Hub path. */
const PINNED_IMAGE = /^([a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?\/)?[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*@sha256:[0-9a-f]{64}$/;

/** True for an image by digest (the setting of a mirror must name the content, not a tag). */
export function isPinnedImage(reference: string): boolean {
  return reference.length <= 512 && PINNED_IMAGE.test(reference);
}

/** The digest of an image by digest, or null. */
export function imageDigest(reference: string): string | null {
  return /@(sha256:[0-9a-f]{64})$/.exec(reference)?.[1] ?? null;
}

/**
 * The images to try for the builder, in order: the image of the settings, then the pinned Docker Hub image when the
 * first is a mirror of it (the same digest at another name: the content is the same). One image when there is no
 * mirror.
 */
export function builderImages(image: string): string[] {
  return image !== BUILDKIT_IMAGE && imageDigest(image) === BUILDKIT_DIGEST ? [image, BUILDKIT_IMAGE] : [image];
}

/** A name as the engine lists it: no `docker.io/` and no `library/`. */
function shortName(name: string): string {
  const short = name.replace(/^docker\.io\//, "");
  return /^library\/[^/]+$/.test(short.replace(/[@:].*$/, "")) ? short.slice("library/".length) : short;
}

/** The repository of a name: no tag, no digest. */
function repositoryOf(name: string): string {
  return name.replace(/@.*$/, "").replace(/:[^/:]*$/, "");
}

/**
 * True for an image of the engine that is only the builder image of Sand: each of its names (RepoTags and
 * RepoDigests) is the preloaded repository (`sand-builder.invalid/...`, any tag or digest: no one else can write it), or
 * a digest name of the repository of the builder image or of its mirror (the engine records the digest of a pull; an
 * image of the agent always has a tag in the namespace of its sandbox). The list of images of the sandbox leaves it
 * out: it is Sand's, not the agent's. An image with another name (the agent pulled `moby/buildkit` by a tag) stays.
 */
export function isBuilderImage(settings: BuilderSettings, names: string[]): boolean {
  const local = repositoryOf(BUILDKIT_LOCAL_IMAGE);
  const pulled = new Set(builderImages(settings.image).map((image) => repositoryOf(shortName(image))));
  const own = (name: string) => {
    const short = shortName(name);
    return repositoryOf(short) === local || (short.includes("@") && pulled.has(repositoryOf(short)));
  };
  const real = names.filter((name) => name !== "<none>:<none>" && name !== "<none>@<none>");
  return real.length > 0 && real.every(own);
}
/** The cap of the build cache (MB): buildkitd collects the old records above it. */
export const BUILDKIT_KEEP_MB = 10240;
/** The only command of an exec in the builder: the buildx remote driver runs it through `docker exec -i`. */
export const DIAL_STDIO = ["buildctl", "dial-stdio"];
/** The socket of rootless buildkitd in the image. */
const BUILDKIT_SOCKET = "/run/user/1000/buildkit/buildkitd.sock";
/** The cache of rootless buildkitd in the image. */
const BUILDKIT_STATE = "/home/user/.local/share/buildkit";

/** The engine name of the builder container and of its volume. */
export function builderName(sandbox: string): string {
  return `${BUILDER_NAME}-${sandbox}`;
}

export interface BuilderSettings {
  image: string;
  keepMb: number;
  /**
   * The AppArmor profile of the builder on an engine with AppArmor (SAND_BROKER_BUILDKIT_APPARMOR). Not set: the broker
   * picks it (builderAppArmor).
   */
  apparmor?: string;
  /**
   * The archive of the preloaded builder image (SAND_BROKER_BUILDKIT_ARCHIVE; BUILDKIT_ARCHIVE on an Azure Docker
   * host): for the pinned content (`image` with BUILDKIT_DIGEST), the broker loads it into the engine and runs
   * BUILDKIT_LOCAL_IMAGE, with no pull. Not set (the Docker backend): the engine pulls the image.
   */
  archive?: string;
  /**
   * The certificate authority of the egress proxy of the sandbox (PEM; SAND_BROKER_BUILDKIT_CA): the proxy reads the
   * HTTPS requests of the hosts with rules, and a platform egress proxy can read all. buildkitd trusts it for its pulls
   * (the file BUILDER_CA_DIR/BUILDER_CA_FILE: Go reads each file of /etc/ssl/certs).
   */
  ca?: string;
  /**
   * The address (`<host>:<port>`, plain HTTP) of the local registry of the sandbox as the builder reaches it
   * (registry.ts; SAND_BROKER_REGISTRY_LISTEN): buildkitd asks it first for each name of the hosts of
   * REGISTRY_MIRRORS, then the registry of the name. Not set: no local registry (a broker with no setting).
   */
  registry?: string;
}

/**
 * The registry hosts whose names the local registry of the sandbox serves first (buildkitd.toml has one mirror entry
 * per host: it has no wildcard). docker.io covers the short names (`mybase`, `myorg/app:1`).
 */
export const REGISTRY_MIRRORS = ["docker.io", "ghcr.io", "mcr.microsoft.com", "quay.io", "gcr.io", "public.ecr.aws", "registry.k8s.io", "localhost", "localhost:5000"];

/** The folder and the file of the configuration of buildkitd in the builder (builderConfig). */
export const BUILDER_CONFIG_DIR = "/etc";
export const BUILDER_CONFIG_FILE = "sand-buildkitd.toml";

/**
 * The buildkitd.toml of the builder: the local registry of the sandbox (`address`, plain HTTP) as the first mirror of
 * each host of REGISTRY_MIRRORS. buildkitd asks the mirror, then the host itself: a 404 (or no answer) of the mirror
 * goes on to the host.
 */
export function builderConfig(address: string): string {
  const lines = ["# sand: the local registry of the sandbox (docs/docker-design.md, \"The local registry of the sandbox\")."];
  for (const host of REGISTRY_MIRRORS) lines.push(`[registry."${host}"]`, `  mirrors = ["${address}"]`, "");
  lines.push(`[registry."${address}"]`, "  http = true", "");
  return lines.join("\n");
}

/** The host of an address `<host>:<port>` (an IPv6 address in brackets loses them). */
function hostOf(address: string): string {
  const bracket = /^\[([^\]]+)\](:\d+)?$/.exec(address);
  if (bracket) return bracket[1]!;
  return address.replace(/:\d+$/, "");
}

/**
 * The environment of the builder: the variables of the sandbox, and the host of the local registry in NO_PROXY and
 * no_proxy when the sandbox has a proxy (buildkitd goes to the local registry directly, not through the egress proxy).
 */
export function builderEnvironment(env: Record<string, string>, registry?: string): Record<string, string> {
  const proxied = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].some((key) => env[key]);
  if (!registry || !proxied) return env;
  const host = hostOf(registry);
  const out = { ...env };
  for (const key of ["NO_PROXY", "no_proxy"]) {
    const list = (out[key] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
    if (!list.includes(host)) list.push(host);
    out[key] = list.join(",");
  }
  return out;
}

/** The folder and the file of the certificate authority of the sandbox in the builder (certificateArchive). */
export const BUILDER_CA_DIR = "/etc/ssl/certs";
export const BUILDER_CA_FILE = "sand-ca.crt";

/** True if the text has a PEM certificate. */
export function isCertificate(text: string): boolean {
  return /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(text);
}

/**
 * A tar archive (ustar) with one file, BUILDER_CA_FILE: the certificate authority, mode 0644, owned by root. The
 * broker puts it in BUILDER_CA_DIR of the builder container before its start (PUT /containers/{id}/archive).
 */
export function certificateArchive(pem: string): Buffer {
  return fileArchive(BUILDER_CA_FILE, pem.endsWith("\n") ? pem : `${pem}\n`);
}

/** A tar archive (ustar) with one file `name` (no folder), mode 0644, owned by root. */
export function fileArchive(name: string, text: string): Buffer {
  const content = Buffer.from(text);
  const header = Buffer.alloc(512);
  const field = (offset: number, length: number, value: string) => header.write(value, offset, length, "ascii");
  const octal = (offset: number, length: number, value: number) => field(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  field(0, 100, name);
  octal(100, 8, 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, content.length);
  octal(136, 12, 0);
  header.fill(" ", 148, 156);
  field(156, 1, "0");
  field(257, 6, "ustar\0");
  field(263, 2, "00");
  let sum = 0;
  for (const byte of header) sum += byte;
  field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding, Buffer.alloc(1024)]);
}

export const DEFAULT_BUILDER: BuilderSettings = { image: BUILDKIT_IMAGE, keepMb: BUILDKIT_KEEP_MB };

/**
 * The AppArmor profile that lets rootless BuildKit make its user namespace on a host that restricts them
 * (kernel.apparmor_restrict_unprivileged_userns=1, the default of Ubuntu 23.10 and later): `unconfined` plus the
 * `userns` permission, for the builder only. The host loads it (infra/apparmor/sand-builder); the sysctl stays 1.
 */
export const BUILDER_APPARMOR_PROFILE = "sand-builder";

/**
 * The AppArmor profile of the builder: the one of the settings, else `sand-builder` if the host restricts the user
 * namespaces of unconfined programs (`restricted`), else `unconfined` (the default profile of the engine refuses the
 * mounts of rootless BuildKit). null: the engine has no AppArmor.
 */
export function builderAppArmor(settings: BuilderSettings, engineHasAppArmor: boolean, restricted: boolean): string | null {
  if (!engineHasAppArmor) return null;
  if (settings.apparmor) return settings.apparmor;
  return restricted ? BUILDER_APPARMOR_PROFILE : "unconfined";
}

/**
 * The seccomp profile of the builder: the default profile of the engine, and the calls that rootless BuildKit needs
 * without CAP_SYS_ADMIN of the engine (its user namespace gives it the capability inside): the mounts, pivot_root,
 * setns, the host and domain name of a step, and `unshare` and `clone` with any namespace, also a network namespace.
 * clone3 stays ENOSYS (the C library then uses clone).
 *
 * A new network namespace (BuildKit makes one for `RUN --network=none` and for the container of a `# syntax=`
 * frontend) can only take network away (docs/docker-design.md, "Network namespaces in the builder"): it is made in the
 * user namespace of rootlesskit and has only a loopback device; a route out of it needs a device in the network
 * namespace of the container, which belongs to the user namespace of the host, where the builder has no
 * CAP_NET_ADMIN. buildkitd runs `--oci-worker-net=host` and rootlesskit `--net=host --port-driver=none` (no
 * slirp4netns, no port driver, no CNI bridge): each step that has a network has the network of the container, the
 * sandbox network and its egress. A program that a step brings to relay a new namespace (slirp4netns) relays through
 * that same network.
 */
export function builderSeccomp(): Record<string, unknown> {
  const profile = structuredClone(SECCOMP_DEFAULT) as unknown as { syscalls: Record<string, unknown>[] };
  profile.syscalls.push(
    {
      names: ["mount", "umount", "umount2", "pivot_root", "setns", "sethostname", "setdomainname", "mount_setattr", "move_mount", "open_tree", "fsopen", "fsconfig", "fsmount", "fspick"],
      action: "SCMP_ACT_ALLOW",
      comment: "sand: rootless BuildKit (user and mount namespaces)",
    },
    {
      names: ["unshare"],
      action: "SCMP_ACT_ALLOW",
      comment: "sand: rootless BuildKit (namespaces; a new network namespace is empty)",
    },
    {
      names: ["clone"],
      action: "SCMP_ACT_ALLOW",
      excludes: { arches: ["s390", "s390x"] },
      comment: "sand: rootless BuildKit (namespaces; a new network namespace is empty)",
    },
  );
  return profile as unknown as Record<string, unknown>;
}

/**
 * The command of the builder: rootlesskit with the network of the container (`--net=host`: no new network namespace,
 * no slirp4netns) and no port driver, then buildkitd with the steps on that network (`--oci-worker-net=host`; `none`
 * stays possible: an empty namespace).
 */
export const BUILDER_ENTRYPOINT = ["rootlesskit", "--net=host", "--port-driver=none", "buildkitd"];

export interface BuilderScope {
  sandbox: string;
  network: string;
  nanoCpus: number;
  memoryBytes: number;
  pidsLimit: number;
  env: Record<string, string>;
}

/**
 * The create body of the builder container. `apparmor`: its AppArmor profile (builderAppArmor), null on an engine
 * with no AppArmor. The labels have the hash of the rest of the body.
 */
export function builderContainer(scope: BuilderScope, settings: BuilderSettings, apparmor: string | null): Record<string, unknown> {
  const reserved = Math.floor(settings.keepMb / 2);
  const body: Record<string, unknown> = {
    Image: settings.image,
    Entrypoint: BUILDER_ENTRYPOINT,
    Cmd: [
      "--oci-worker-no-process-sandbox", "--oci-worker-net=host", "--oci-worker-gc", `--oci-worker-gc-keepstorage=${reserved},0,${settings.keepMb}`,
      ...(settings.registry ? [`--config=${BUILDER_CONFIG_DIR}/${BUILDER_CONFIG_FILE}`] : []),
    ],
    Env: Object.entries(builderEnvironment(scope.env, settings.registry)).map(([name, value]) => `${name}=${value}`),
    HostConfig: {
      NetworkMode: scope.network,
      NanoCpus: scope.nanoCpus,
      Memory: scope.memoryBytes,
      MemorySwap: scope.memoryBytes,
      PidsLimit: scope.pidsLimit,
      SecurityOpt: [`seccomp=${JSON.stringify(builderSeccomp())}`, ...(apparmor ? [`apparmor=${apparmor}`] : [])],
      Mounts: [{ Type: "volume", Source: builderName(scope.sandbox), Target: BUILDKIT_STATE }],
    },
  };
  // The certificate authority and buildkitd.toml go in files of the container (ensureBuilder), not in the body: their
  // hashes are here.
  // The image counts by its content: a mirror and its Docker Hub source (the same digest) are the same settings.
  const content = { ...body, Image: imageDigest(settings.image) ?? settings.image };
  const config = createHash("sha256").update(JSON.stringify(content)).update(settings.ca ?? "").update(settings.registry ? `\0${builderConfig(settings.registry)}` : "").digest("hex").slice(0, 32);
  body.Labels = { [LABEL_BUILDER]: scope.sandbox, [LABEL_BUILDER_CONFIG]: config };
  return body;
}

/**
 * The checked body of an exec in the builder: only `buildctl dial-stdio`, as the buildx remote driver sends it, with
 * no user, no environment, no working directory and no TTY. The command waits for the socket of buildkitd (a new
 * builder starts in about a second), then is `buildctl dial-stdio`.
 */
export function builderExec(spec: Record<string, unknown>): Record<string, unknown> {
  const cmd = spec.Cmd;
  const exact = Array.isArray(cmd) && cmd.length === DIAL_STDIO.length && cmd.every((part, index) => part === DIAL_STDIO[index]);
  const empty = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  const plain = spec.Privileged !== true && spec.Tty !== true && empty(spec.User) && empty(spec.Env) && empty(spec.WorkingDir);
  if (!exact || !plain) {
    throw new Error(`the builder ${BUILDER_NAME} runs only "buildctl dial-stdio" (docker buildx with the builder "sand")`);
  }
  return {
    AttachStdin: spec.AttachStdin === true,
    AttachStdout: spec.AttachStdout !== false,
    AttachStderr: spec.AttachStderr !== false,
    Tty: false,
    Cmd: ["sh", "-c", `i=0; while [ ! -S ${BUILDKIT_SOCKET} ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; exec buildctl dial-stdio`],
  };
}
