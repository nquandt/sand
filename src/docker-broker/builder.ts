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
 *   engine and the calls of the user and mount namespaces of rootless BuildKit, but no new network namespace;
 * - buildkitd with no insecure entitlements (it refuses `security.insecure` and `network.host`), and a garbage
 *   collection cap for its cache, in the volume `sand-builder-<sandbox>`.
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
   * The certificate authority of the egress proxy of the sandbox (PEM; SAND_BROKER_BUILDKIT_CA): the proxy reads the
   * HTTPS requests of the hosts with rules, and a platform egress proxy can read all. buildkitd trusts it for its pulls
   * (the file BUILDER_CA_DIR/BUILDER_CA_FILE: Go reads each file of /etc/ssl/certs).
   */
  ca?: string;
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
  const content = Buffer.from(pem.endsWith("\n") ? pem : `${pem}\n`);
  const header = Buffer.alloc(512);
  const field = (offset: number, length: number, value: string) => header.write(value, offset, length, "ascii");
  const octal = (offset: number, length: number, value: number) => field(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
  field(0, 100, BUILDER_CA_FILE);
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

/** CLONE_NEWNET: a new network namespace. */
const CLONE_NEWNET = 0x40000000;

/**
 * The seccomp profile of the builder: the default profile of the engine, and the calls that rootless BuildKit needs
 * without CAP_SYS_ADMIN of the engine (its user namespace gives it the capability inside): the mounts, pivot_root,
 * setns, the host and domain name of a step. `unshare` and `clone` only without CLONE_NEWNET: a step cannot make a
 * network namespace, so it has the network of the builder (the sandbox network), and the kernel code of new network
 * devices and nf_tables stays out of reach. clone3 stays ENOSYS (the C library then uses clone).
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
      args: [{ index: 0, value: CLONE_NEWNET, valueTwo: 0, op: "SCMP_CMP_MASKED_EQ" }],
      comment: "sand: namespaces, but no network namespace",
    },
    {
      names: ["clone"],
      action: "SCMP_ACT_ALLOW",
      args: [{ index: 0, value: CLONE_NEWNET, valueTwo: 0, op: "SCMP_CMP_MASKED_EQ" }],
      excludes: { arches: ["s390", "s390x"] },
      comment: "sand: namespaces, but no network namespace",
    },
  );
  return profile as unknown as Record<string, unknown>;
}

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
    Cmd: ["--oci-worker-no-process-sandbox", "--oci-worker-net=host", "--oci-worker-gc", `--oci-worker-gc-keepstorage=${reserved},0,${settings.keepMb}`],
    Env: Object.entries(scope.env).map(([name, value]) => `${name}=${value}`),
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
  // The certificate authority goes in a file of the container (ensureBuilder), not in the body: its hash is here.
  // The image counts by its content: a mirror and its Docker Hub source (the same digest) are the same settings.
  const content = { ...body, Image: imageDigest(settings.image) ?? settings.image };
  const config = createHash("sha256").update(JSON.stringify(content)).update(settings.ca ?? "").digest("hex").slice(0, 32);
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
