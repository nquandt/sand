// BuildKit in a sandbox (docs/docker-design.md, "BuildKit in a sandbox"): the builder of the sandbox (builder.ts),
// its routes in the broker, `docker load` with the names of the sandbox (load.ts), and the events of the sandbox only.
// Unit tests, and a fake engine for the request handler. No real engine, no timers.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import { Readable } from "node:stream";
import { type BrokerScope, LABEL_BROKER, Refusal, planRequest, rewriteAnswer, startBroker, streamError } from "../src/docker-broker/broker.ts";
import { BUILDER_APPARMOR_PROFILE, BUILDER_CA_DIR, BUILDER_CA_FILE, BUILDER_NAME, BUILDKIT_DIGEST, BUILDKIT_IMAGE, BUILDKIT_LOCAL_IMAGE, BUILDKIT_REPOSITORY, isBuilderImage, BUILDKIT_TAG, builderImages, imageDigest, isPinnedImage, builderAppArmor, builderContainer, certificateArchive, isCertificate, builderExec, builderName, builderSeccomp, DEFAULT_BUILDER, LABEL_BUILDER, LABEL_BUILDER_CONFIG } from "../src/docker-broker/builder.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineFilter, NamespaceStream, ownEvent } from "../src/docker-broker/images.ts";
import { GRPC_FAILED_PRECONDITION, grpcErrorBlock, h2Frame, stdFrame } from "../src/docker-broker/dial-error.ts";
import { serveTunnel } from "../src/docker-host/tunnel.ts";
import { fakeDialer, gate } from "./fake-tunnel.ts";
import { ChunkedBody, ChunkEncoder, entryPath, LengthBody, LoadRefusal, LoadRewriter, rewriteIndex, rewriteManifest } from "../src/docker-broker/load.ts";

const scope: BrokerScope = {
  sandbox: "s1",
  network: "sand-box-g1",
  nanoCpus: 2e9,
  memoryBytes: 2048 * 1024 * 1024,
  pidsLimit: 2048,
  env: { HTTP_PROXY: "http://sand-proxy:3128", HTTPS_PROXY: "http://sand-proxy:3128" },
};

function refusal(action: () => unknown): Refusal {
  try {
    action();
  } catch (error) {
    if (error instanceof Refusal) return error;
    throw error;
  }
  throw new Error("no refusal");
}

// == A small tar writer (ustar), for the archives of the tests.

interface Entry {
  name: string;
  data?: string | Buffer;
  type?: string;
  linkname?: string;
  /** A PAX header with these records before the entry. */
  pax?: Record<string, string>;
  /** A GNU long name header ("L") before the entry. */
  longName?: string;
  /** A wrong checksum. */
  badChecksum?: boolean;
}

function header(name: string, size: number, type: string, linkname = "", badChecksum = false): Buffer {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, "latin1");
  block.write("0000644\0", 100, "latin1");
  block.write("0000000\0", 108, "latin1");
  block.write("0000000\0", 116, "latin1");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  block.write("00000000000\0", 136, "latin1");
  block.write(type, 156, "latin1");
  block.write(linkname, 157, "latin1");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  if (badChecksum) sum += 1;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

function padded(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

function paxData(records: Record<string, string>): Buffer {
  return Buffer.from(
    Object.entries(records)
      .map(([key, value]) => {
        const body = ` ${key}=${value}\n`;
        let length = body.length + 1;
        while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
        return `${length}${body}`;
      })
      .join(""),
  );
}

function tar(entries: Entry[], end = true): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    if (entry.pax) {
      const data = paxData(entry.pax);
      parts.push(header("PaxHeader", data.length, "x"), padded(data));
    }
    if (entry.longName) {
      const data = Buffer.from(`${entry.longName}\0`);
      parts.push(header("././@LongLink", data.length, "L"), padded(data));
    }
    const data = typeof entry.data === "string" ? Buffer.from(entry.data) : (entry.data ?? Buffer.alloc(0));
    parts.push(header(entry.name, data.length, entry.type ?? "0", entry.linkname, entry.badChecksum), padded(data));
  }
  if (end) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** The entries of a tar: name, type and data (no PAX or long names: the rewriter writes plain headers). */
function untar(archive: Buffer): { name: string; type: string; data: Buffer }[] {
  const entries: { name: string; type: string; data: Buffer }[] = [];
  let offset = 0;
  let longName: string | undefined;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const name = block.subarray(0, 100).toString("latin1").replace(/\0.*$/s, "");
    const size = Number.parseInt(block.subarray(124, 136).toString("latin1").replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(block[156]!);
    const data = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + size + ((512 - (size % 512)) % 512);
    if (type === "L") {
      longName = data.toString("latin1").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x") continue;
    entries.push({ name: longName ?? name, type, data: Buffer.from(data) });
    longName = undefined;
  }
  return entries;
}

/** The archive through the rewriter, in pieces of `step` bytes: the output, or the refusal. */
async function rewrite(archive: Buffer, step = archive.length): Promise<Buffer> {
  const rewriter = new LoadRewriter("s1");
  const chunks: Buffer[] = [];
  rewriter.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    rewriter.on("end", resolve);
    rewriter.on("error", reject);
  });
  for (let offset = 0; offset < archive.length; offset += step) rewriter.write(archive.subarray(offset, offset + step));
  rewriter.end();
  await done;
  return Buffer.concat(chunks);
}

async function rewriteRefusal(archive: Buffer): Promise<string> {
  try {
    await rewrite(archive);
  } catch (error) {
    if (error instanceof LoadRefusal) return error.message;
    throw error;
  }
  throw new Error("no refusal");
}

const LAYER = Buffer.alloc(3000, 7);
const MANIFEST = JSON.stringify([{ Config: "blobs/sha256/c", RepoTags: ["app:1", "ghcr.io/org/tool:2"], Layers: ["blobs/sha256/l"] }]);
const INDEX = JSON.stringify({
  schemaVersion: 2,
  manifests: [
    { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: "sha256:m", size: 1, annotations: { "io.containerd.image.name": "docker.io/library/app:1", "org.opencontainers.image.ref.name": "1" } },
    { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: "sha256:n", size: 1, annotations: { "org.opencontainers.image.ref.name": "web:2" } },
    { mediaType: "application/vnd.oci.image.manifest.v1+json", digest: "sha256:o", size: 1 },
  ],
});

describe("BuildKit: the builder container", () => {
  test("the builder: the sandbox network, the limits, the proxy variables, a volume, no privilege, its labels", () => {
    const body = builderContainer(scope, DEFAULT_BUILDER, null);
    const host = body.HostConfig as Record<string, unknown>;
    expect(body.Image).toBe(BUILDKIT_IMAGE);
    expect(BUILDKIT_IMAGE).toMatch(/^moby\/buildkit@sha256:[0-9a-f]{64}$/);
    // The network of the container for rootlesskit and the steps: no slirp4netns, no port driver, no CNI bridge.
    expect(body.Entrypoint).toEqual(["rootlesskit", "--net=host", "--port-driver=none", "buildkitd"]);
    expect(body.Cmd).toEqual(["--oci-worker-no-process-sandbox", "--oci-worker-net=host", "--oci-worker-gc", "--oci-worker-gc-keepstorage=5120,0,10240"]);
    expect(body.Env).toEqual(["HTTP_PROXY=http://sand-proxy:3128", "HTTPS_PROXY=http://sand-proxy:3128"]);
    expect(host).toMatchObject({ NetworkMode: "sand-box-g1", NanoCpus: 2e9, Memory: scope.memoryBytes, MemorySwap: scope.memoryBytes, PidsLimit: 2048 });
    expect(host.Mounts).toEqual([{ Type: "volume", Source: "sand-builder-s1", Target: "/home/user/.local/share/buildkit" }]);
    for (const field of ["Privileged", "CapAdd", "Devices", "PidMode", "UsernsMode", "CgroupParent", "Binds"]) expect(host[field]).toBeUndefined();
    const security = host.SecurityOpt as string[];
    expect(security).toHaveLength(1);
    expect(security[0]!.startsWith("seccomp={")).toBe(true);
    expect(security.some((option) => /unconfined/.test(option) && !option.startsWith("seccomp="))).toBe(false);
    expect(body.Labels).toEqual({ [LABEL_BUILDER]: "s1", [LABEL_BUILDER_CONFIG]: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect((body.Labels as Record<string, string>)[LABEL_BROKER]).toBeUndefined();
    // AppArmor: only an engine with AppArmor gets the option (its default profile refuses the mounts).
    expect((builderContainer(scope, DEFAULT_BUILDER, "unconfined").HostConfig as Record<string, unknown>).SecurityOpt).toContain("apparmor=unconfined");
    expect((builderContainer(scope, DEFAULT_BUILDER, "sand-builder").HostConfig as Record<string, unknown>).SecurityOpt).toContain("apparmor=sand-builder");
  });

  test("the AppArmor profile: none with no AppArmor, sand-builder where the host restricts user namespaces, else unconfined", () => {
    expect(builderAppArmor(DEFAULT_BUILDER, false, true)).toBeNull();
    expect(builderAppArmor(DEFAULT_BUILDER, true, false)).toBe("unconfined");
    expect(builderAppArmor(DEFAULT_BUILDER, true, true)).toBe(BUILDER_APPARMOR_PROFILE);
    expect(BUILDER_APPARMOR_PROFILE).toBe("sand-builder");
    expect(builderAppArmor({ ...DEFAULT_BUILDER, apparmor: "site-builder" }, true, true)).toBe("site-builder");
    expect(builderAppArmor({ ...DEFAULT_BUILDER, apparmor: "site-builder" }, false, true)).toBeNull();
    // The profile that the host loads: unconfined plus user namespaces, named as the broker names it.
    const profile = readFileSync(join(import.meta.dir, "..", "infra", "apparmor", "sand-builder"), "utf8");
    expect(profile).toMatch(/^profile sand-builder flags=\(unconfined\) \{$/m);
    expect(profile).toMatch(/^\s*userns,$/m);
  });

  test("the hash of the settings changes with the network, the limits and the image", () => {
    const config = (body: Record<string, unknown>) => (body.Labels as Record<string, string>)[LABEL_BUILDER_CONFIG];
    const base = config(builderContainer(scope, DEFAULT_BUILDER, null));
    expect(config(builderContainer(scope, DEFAULT_BUILDER, null))).toBe(base);
    expect(config(builderContainer({ ...scope, network: "sand-box-g2" }, DEFAULT_BUILDER, null))).not.toBe(base);
    expect(config(builderContainer({ ...scope, memoryBytes: 1 }, DEFAULT_BUILDER, null))).not.toBe(base);
    expect(config(builderContainer(scope, { ...DEFAULT_BUILDER, image: "x@sha256:1" }, null))).not.toBe(base);
    // The certificate authority is a file of the container (not in the body): a new one makes the builder again.
    const ca = "-----BEGIN CERTIFICATE-----\nMIIBsand\n-----END CERTIFICATE-----\n";
    expect(config(builderContainer(scope, { ...DEFAULT_BUILDER, ca }, null))).not.toBe(base);
    expect(config(builderContainer(scope, { ...DEFAULT_BUILDER, ca }, null))).toBe(config(builderContainer(scope, { ...DEFAULT_BUILDER, ca }, null)));
    expect(builderContainer(scope, { ...DEFAULT_BUILDER, ca }, null).Env).toEqual(builderContainer(scope, DEFAULT_BUILDER, null).Env);
  });

  test("the mirror of a deployment: the same digest at another name; the same settings; Docker Hub is the fallback", () => {
    const mirror = `sandreg.azurecr.io/${BUILDKIT_REPOSITORY}@${BUILDKIT_DIGEST}`;
    expect(BUILDKIT_IMAGE).toBe(`moby/buildkit@${BUILDKIT_DIGEST}`);
    expect(BUILDKIT_TAG).toBe("v0.35.2-rootless");
    expect(isPinnedImage(mirror)).toBe(true);
    expect(isPinnedImage(BUILDKIT_IMAGE)).toBe(true);
    expect(isPinnedImage("localhost:5000/a/b@sha256:" + "0".repeat(64))).toBe(true);
    for (const bad of [`sandreg.azurecr.io/moby/buildkit:${BUILDKIT_TAG}`, "x@sha256:1", `Bad/Name@${BUILDKIT_DIGEST}`, `a b@${BUILDKIT_DIGEST}`, `${mirror}\n`]) {
      expect(isPinnedImage(bad)).toBe(false);
    }
    expect(imageDigest(mirror)).toBe(BUILDKIT_DIGEST);
    expect(imageDigest("moby/buildkit:latest")).toBeNull();
    expect(builderImages(mirror)).toEqual([mirror, BUILDKIT_IMAGE]);
    expect(builderImages(BUILDKIT_IMAGE)).toEqual([BUILDKIT_IMAGE]);
    // Another image (another digest): no fallback.
    const other = `sandreg.azurecr.io/moby/buildkit@sha256:${"1".repeat(64)}`;
    expect(builderImages(other)).toEqual([other]);
    // The same content: the same settings, so a builder of one is not made again for the other.
    const config = (body: Record<string, unknown>) => (body.Labels as Record<string, string>)[LABEL_BUILDER_CONFIG];
    expect(config(builderContainer(scope, { ...DEFAULT_BUILDER, image: mirror }, null))).toBe(config(builderContainer(scope, DEFAULT_BUILDER, null)));
    expect(config(builderContainer(scope, { ...DEFAULT_BUILDER, image: other }, null))).not.toBe(config(builderContainer(scope, DEFAULT_BUILDER, null)));
    expect(builderContainer(scope, { ...DEFAULT_BUILDER, image: mirror }, null).Image).toBe(mirror);
  });

  test("the certificate authority of the sandbox: a tar archive with one file for /etc/ssl/certs", () => {
    const pem = "-----BEGIN CERTIFICATE-----\nMIIBsand\n-----END CERTIFICATE-----";
    expect(isCertificate(pem)).toBe(true);
    expect(isCertificate("not a certificate")).toBe(false);
    expect(BUILDER_CA_DIR).toBe("/etc/ssl/certs");
    const archive = certificateArchive(pem);
    expect(archive.length % 512).toBe(0);
    const text = (offset: number, length: number) => archive.subarray(offset, offset + length).toString("ascii").replace(/\0.*$/s, "");
    expect(text(0, 100)).toBe(BUILDER_CA_FILE);
    expect(Number.parseInt(text(100, 8), 8)).toBe(0o644);
    expect(Number.parseInt(text(108, 8), 8)).toBe(0);
    const size = Number.parseInt(text(124, 12), 8);
    expect(size).toBe(pem.length + 1);
    expect(text(156, 1)).toBe("0");
    expect(text(257, 6)).toBe("ustar");
    // The checksum: the sum of the header bytes, with its own field as spaces.
    const header = Buffer.from(archive.subarray(0, 512));
    const stored = Number.parseInt(text(148, 8).trim(), 8);
    header.fill(" ", 148, 156);
    expect(stored).toBe(header.reduce((sum, byte) => sum + byte, 0));
    expect(archive.subarray(512, 512 + size).toString()).toBe(`${pem}\n`);
    // Then the end: two blocks of zeros.
    expect(archive.subarray(archive.length - 1024).every((byte) => byte === 0)).toBe(true);
  });

  test("the seccomp profile: the default of the engine, mounts, and the namespaces of rootless BuildKit with a network namespace", () => {
    const profile = builderSeccomp() as { defaultAction: string; syscalls: { names: string[]; action: string; args?: unknown[]; includes?: unknown; excludes?: unknown }[] };
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
    const allowedAlways = (name: string) => profile.syscalls.some((rule) => rule.names.includes(name) && rule.action === "SCMP_ACT_ALLOW" && !rule.args?.length && !rule.includes);
    // unshare and clone with any namespace (RUN --network=none and the # syntax= frontends need a network namespace).
    for (const name of ["mount", "umount2", "pivot_root", "setns", "sethostname", "fsopen", "open_tree", "unshare", "clone"]) expect(allowedAlways(name)).toBe(true);
    for (const name of ["clone3", "bpf", "perf_event_open", "keyctl", "ptrace_attach_unknown"]) expect(allowedAlways(name)).toBe(false);
    const sand = profile.syscalls.filter((rule) => String((rule as { comment?: string }).comment ?? "").startsWith("sand:"));
    expect(sand.map((rule) => rule.names.join(",")).sort()).toEqual(["clone", "mount,umount,umount2,pivot_root,setns,sethostname,setdomainname,mount_setattr,move_mount,open_tree,fsopen,fsconfig,fsmount,fspick", "unshare"]);
    for (const rule of sand) expect(rule.args).toBeUndefined();
    // The vendored default is not changed by a call.
    expect((builderSeccomp() as { syscalls: unknown[] }).syscalls.length).toBe(profile.syscalls.length);
  });

  test("an exec in the builder: only buildctl dial-stdio, as buildx sends it", () => {
    const exec = builderExec({ User: "", Privileged: false, Tty: false, AttachStdin: true, AttachStderr: true, AttachStdout: true, Detach: false, DetachKeys: "", Env: null, WorkingDir: "", Cmd: ["buildctl", "dial-stdio"] });
    expect(exec).toMatchObject({ AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false });
    expect((exec.Cmd as string[]).slice(0, 2)).toEqual(["sh", "-c"]);
    expect((exec.Cmd as string[])[2]).toEndWith("exec buildctl dial-stdio");
    for (const spec of [
      { Cmd: ["sh"] },
      { Cmd: ["buildctl", "dial-stdio", "--addr", "tcp://x"] },
      { Cmd: ["buildctl"] },
      { Cmd: "buildctl dial-stdio" },
      { Cmd: ["buildctl", "dial-stdio"], User: "0" },
      { Cmd: ["buildctl", "dial-stdio"], Privileged: true },
      { Cmd: ["buildctl", "dial-stdio"], Env: ["BUILDKIT_HOST=tcp://x"] },
      { Cmd: ["buildctl", "dial-stdio"], WorkingDir: "/" },
      { Cmd: ["buildctl", "dial-stdio"], Tty: true },
    ]) {
      expect(() => builderExec(spec)).toThrow("buildctl dial-stdio");
    }
  });
});

describe("BuildKit: the routes of the builder", () => {
  test("sand-builder: an inspect, the logs and a checked exec reach the builder of the sandbox", () => {
    expect(planRequest(scope, "GET", "/v1.47/containers/sand-builder/json", undefined)).toMatchObject({ target: "/v1.47/containers/sand-builder-s1/json", builder: "inspect", owned: [] });
    expect(planRequest(scope, "GET", "/containers/sand-builder/logs?stdout=1", undefined)).toMatchObject({ target: "/containers/sand-builder-s1/logs?stdout=1", builder: "logs" });
    const exec = planRequest(scope, "POST", "/containers/sand-builder/exec", { Cmd: ["buildctl", "dial-stdio"], AttachStdin: true });
    expect(exec).toMatchObject({ target: "/containers/sand-builder-s1/exec", builder: "exec", json: true });
    expect((exec.body!.Cmd as string[])[0]).toBe("sh");
  });

  test("each other request on sand-builder, and a container named sand-builder, is refused", () => {
    for (const [method, target, body] of [
      ["POST", "/containers/sand-builder/exec", { Cmd: ["sh"] }],
      ["POST", "/containers/sand-builder/stop", undefined],
      ["POST", "/containers/sand-builder/kill", undefined],
      ["POST", "/containers/sand-builder/start", undefined],
      ["DELETE", "/containers/sand-builder", undefined],
      ["POST", "/containers/sand-builder/update", { Memory: 1 }],
      ["GET", "/containers/sand-builder/archive?path=/", undefined],
      ["PUT", "/containers/sand-builder/archive?path=/", undefined],
      ["POST", "/containers/sand-builder/attach", undefined],
      ["GET", "/containers/sand-builder/export", undefined],
      ["POST", "/containers/sand-builder/commit", undefined],
    ] as const) {
      const error = refusal(() => planRequest(scope, method, target, body as Record<string, unknown> | undefined));
      expect([target, error.status]).toEqual([target, 403]);
      expect(error.message).toStartWith("sand: ");
    }
    for (const target of ["/containers/create?name=sand-builder", "/containers/create?name=%2Fsand-builder", "/containers/web/rename?name=sand-builder"]) {
      expect(refusal(() => planRequest(scope, "POST", target, { Image: "alpine" })).status).toBe(409);
    }
    // The engine name of the builder is not a name of the agent: it gets the prefix of the sandbox.
    expect(planRequest(scope, "GET", "/containers/sand-builder-s1/json", undefined).owned).toEqual([{ kind: "container", ref: "sand-s1-sand-builder-s1" }]);
  });

  test("a buildx docker-container builder (privileged) is refused with the name of the builder sand", () => {
    const error = refusal(() => planRequest(scope, "POST", "/containers/create?name=buildx_buildkit_x0", { Image: "moby/buildkit:buildx-stable-1", HostConfig: { Privileged: true } }));
    expect(error.status).toBe(403);
    expect(error.message).toContain('builder "sand"');
  });
});

describe("BuildKit: the image of the builder is not in the image list of the sandbox", () => {
  test("the digests of the builder repository and its mirror, and the preloaded repository, are left out; an image with another name stays", () => {
    const list = [
      { Id: "pulled", RepoTags: [], RepoDigests: [`moby/buildkit@${BUILDKIT_DIGEST}`] },
      { Id: "pulled-containerd", RepoTags: null, RepoDigests: [`docker.io/moby/buildkit@${BUILDKIT_DIGEST}`] },
      { Id: "preloaded", RepoTags: [BUILDKIT_LOCAL_IMAGE], RepoDigests: [] },
      { Id: "agent-tag", RepoTags: ["moby/buildkit:latest"], RepoDigests: [`moby/buildkit@${BUILDKIT_DIGEST}`] },
      { Id: "platform-digest", RepoTags: [], RepoDigests: [`moby/buildkit@sha256:${"1".repeat(64)}`] },
      { Id: "loaded", RepoTags: [BUILDKIT_LOCAL_IMAGE], RepoDigests: [`sand-builder.invalid/moby/buildkit@sha256:${"2".repeat(64)}`] },
      { Id: "agent-pull", RepoTags: ["sand.invalid/s1/moby/buildkit:latest"], RepoDigests: [`moby/buildkit@sha256:${"3".repeat(64)}`] },
      { Id: "other-repository", RepoTags: [], RepoDigests: [`moby/buildkit-fork@${BUILDKIT_DIGEST}`] },
      { Id: "alpine", RepoTags: ["alpine:3.22"], RepoDigests: [] },
      { Id: "dangling", RepoTags: ["<none>:<none>"], RepoDigests: ["<none>@<none>"] },
    ];
    const ids = (answer: unknown) => (answer as { Id: string }[]).map((image) => image.Id);
    expect(ids(rewriteAnswer(scope, "images", list))).toEqual(["agent-tag", "agent-pull", "other-repository", "alpine", "dangling"]);
    const mirror = `sandreg.azurecr.io/moby/buildkit@${BUILDKIT_DIGEST}`;
    const mirrored = { ...scope, builder: { ...DEFAULT_BUILDER, image: mirror } };
    expect(ids(rewriteAnswer(mirrored, "images", [{ Id: "mirror", RepoTags: [], RepoDigests: [mirror] }, ...list]))).toEqual(["agent-tag", "agent-pull", "other-repository", "alpine", "dangling"]);
    expect(isBuilderImage(DEFAULT_BUILDER, [])).toBe(false);
  });
});

describe("BuildKit: docker load with the names of the sandbox", () => {
  test("manifest.json and index.json: the names go into the namespace", () => {
    expect(JSON.parse(rewriteManifest("s1", Buffer.from(MANIFEST)).toString())[0].RepoTags).toEqual(["sand.invalid/s1/app:1", "sand.invalid/s1/ghcr.io/org/tool:2"]);
    const index = JSON.parse(rewriteIndex("s1", Buffer.from(INDEX)).toString());
    expect(index.manifests[0].annotations).toEqual({ "io.containerd.image.name": "sand.invalid/s1/app:1", "org.opencontainers.image.ref.name": "1" });
    // A ref name with no image name: the engine reads it as the name.
    expect(index.manifests[1].annotations).toEqual({ "io.containerd.image.name": "sand.invalid/s1/web:2", "org.opencontainers.image.ref.name": "2" });
    expect(index.manifests[2].annotations).toBeUndefined();
    expect(index.schemaVersion).toBe(2);
  });

  test("a name under sand.invalid, a digest only, a name that is not valid: refused", () => {
    for (const name of ["sand.invalid/s2/app:1", "SAND.INVALID/s2/app:1", "app@sha256:" + "a".repeat(64), "Not Valid", ""]) {
      expect(() => rewriteManifest("s1", Buffer.from(JSON.stringify([{ RepoTags: [name] }])))).toThrow(LoadRefusal);
    }
    expect(() => rewriteIndex("s1", Buffer.from(JSON.stringify({ manifests: [{ annotations: { "io.containerd.image.name": "sand.invalid/s2/x:1" } }] })))).toThrow(LoadRefusal);
    expect(() => rewriteManifest("s1", Buffer.from("{}"))).toThrow(LoadRefusal);
  });

  test("an archive: the layers go as they are, the names change, repositories goes; any split of the stream", async () => {
    const archive = tar([
      { name: "blobs/", type: "5" },
      { name: "blobs/sha256/l", data: LAYER },
      { name: "legacy/layer.tar", type: "2", linkname: "../blobs/sha256/l" },
      { name: "index.json", data: INDEX },
      { name: "manifest.json", data: MANIFEST },
      { name: "oci-layout", data: '{"imageLayoutVersion":"1.0.0"}' },
      { name: "repositories", data: '{"app":{"1":"x"}}' },
    ]);
    const whole = await rewrite(archive);
    for (const step of [1, 7, 511, 512, 513, 4096]) expect((await rewrite(archive, step)).equals(whole)).toBe(true);
    const entries = untar(whole);
    expect(entries.map((entry) => entry.name)).toEqual(["blobs/", "blobs/sha256/l", "legacy/layer.tar", "index.json", "manifest.json", "oci-layout"]);
    expect(entries[1]!.data.equals(LAYER)).toBe(true);
    expect(JSON.parse(entries[4]!.data.toString())[0].RepoTags).toEqual(["sand.invalid/s1/app:1", "sand.invalid/s1/ghcr.io/org/tool:2"]);
    expect(JSON.parse(entries[3]!.data.toString()).manifests[0].annotations["io.containerd.image.name"]).toBe("sand.invalid/s1/app:1");
    expect(whole.length % 512).toBe(0);
  });

  test("long names: a PAX path and a GNU long name are read (also for manifest.json)", async () => {
    const long = `blobs/${"d".repeat(120)}/layer`;
    const archive = tar([
      { name: "short", pax: { path: long }, data: LAYER },
      { name: "x", longName: "manifest.json", data: MANIFEST },
      { name: "y", pax: { path: "./index.json" }, data: INDEX },
    ]);
    const entries = untar(await rewrite(archive));
    expect(entries.map((entry) => entry.name)).toEqual(["short", "manifest.json", "index.json"]);
    expect(JSON.parse(entries[1]!.data.toString())[0].RepoTags[0]).toBe("sand.invalid/s1/app:1");
    expect(JSON.parse(entries[2]!.data.toString()).manifests[1].annotations["io.containerd.image.name"]).toBe("sand.invalid/s1/web:2");
  });

  test("refused: compressed, links or twice at a name file, absolute paths, '..', a wrong checksum, sparse files", async () => {
    const plain = tar([{ name: "manifest.json", data: MANIFEST }]);
    expect(await rewriteRefusal(Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0]), plain]))).toContain("decompress");
    expect(await rewriteRefusal(Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0]), plain]))).toContain("decompress");
    expect(await rewriteRefusal(tar([{ name: "manifest.json", type: "2", linkname: "evil.json" }]))).toContain("not a plain file");
    expect(await rewriteRefusal(tar([{ name: "./index.json", type: "1", linkname: "x" }]))).toContain("not a plain file");
    expect(await rewriteRefusal(tar([{ name: "manifest.json", data: MANIFEST }, { name: "./manifest.json", data: "[]" }]))).toContain("twice");
    expect(await rewriteRefusal(tar([{ name: "/etc/passwd", data: "x" }]))).toContain("absolute");
    expect(await rewriteRefusal(tar([{ name: "a/../../x", data: "x" }]))).toContain("..");
    expect(await rewriteRefusal(tar([{ name: "x", pax: { path: "../manifest.json" }, data: "x" }]))).toContain("..");
    expect(await rewriteRefusal(tar([{ name: "a", data: "x", badChecksum: true }]))).toContain("checksum");
    expect(await rewriteRefusal(tar([{ name: "a", type: "S", data: "x" }]))).toContain("sparse");
    expect(await rewriteRefusal(tar([{ name: "a", pax: { "GNU.sparse.map": "0,1" }, data: "x" }]))).toContain("sparse");
    expect(await rewriteRefusal(tar([{ name: "manifest.json", data: JSON.stringify([{ RepoTags: ["sand.invalid/s2/x:1"] }]) }]))).toContain("sand.invalid");
    expect(await rewriteRefusal(tar([{ name: "a", data: "x".repeat(1000) }], false).subarray(0, 700))).toContain("middle");
    expect(entryPath("./a//b/")).toBe("a/b");
  });

  test("the body of the request: a length, chunks, and the chunks again", async () => {
    const collect = async (stream: NodeJS.ReadableStream, input: Buffer[]) => {
      const chunks: Buffer[] = [];
      const done = new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        stream.on("end", resolve);
        stream.on("error", reject);
      });
      for (const part of input) (stream as unknown as NodeJS.WritableStream).write(part);
      await done;
      return Buffer.concat(chunks).toString();
    };
    expect(await collect(new LengthBody(5), [Buffer.from("ab"), Buffer.from("cdefg")])).toBe("abcde");
    const chunked = Buffer.from("3\r\nabc\r\n2;x=y\r\nde\r\n0\r\n\r\n");
    expect(await collect(new ChunkedBody(), [...chunked].map((byte) => Buffer.from([byte])))).toBe("abcde");
    const encoder = new ChunkEncoder();
    const out = collect(encoder, [Buffer.from("abc")]);
    encoder.end();
    expect(await out).toBe("3\r\nabc\r\n0\r\n\r\n");
  });
});

describe("isolation: the events and the disk use of other sandboxes", () => {
  const event = (sandbox: string | null, name: string) =>
    `${JSON.stringify({ Type: "container", Action: "start", Actor: { ID: "c", Attributes: { name, image: `sand.invalid/${sandbox ?? "x"}/app:1`, ...(sandbox ? { [LABEL_BROKER]: sandbox } : {}) } } })}\n`;

  test("an event goes only with the label of the sandbox, without the namespace; any split of the stream", () => {
    const stream = event("s1", "sand-s1-web") + event("s2", "sand-s2-db") + event(null, "other") + "not json\n" + event("s1", "sand-s1-api");
    const run = (step: number) => {
      const filter = new LineFilter("s1", ownEvent("s1", LABEL_BROKER));
      const parts: Buffer[] = [];
      for (let offset = 0; offset < stream.length; offset += step) parts.push(filter.push(Buffer.from(stream.slice(offset, offset + step))));
      parts.push(filter.end());
      return Buffer.concat(parts).toString();
    };
    const whole = run(stream.length);
    for (const step of [1, 5, 64]) expect(run(step)).toBe(whole);
    const lines = whole.trim().split("\n").map((line) => JSON.parse(line));
    expect(lines.map((line) => line.Actor.Attributes.name)).toEqual(["sand-s1-web", "sand-s1-api"]);
    expect(lines[0].Actor.Attributes.image).toBe("app:1");
    expect(whole).not.toContain("s2");
  });

  test("the HTTP answer of /events: chunked, filtered", async () => {
    const body = event("s1", "mine") + event("s2", "theirs");
    const answer = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`;
    const stream = new NamespaceStream("s1", ownEvent("s1", LABEL_BROKER));
    const out: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => out.push(chunk));
    const done = new Promise((resolve) => stream.on("end", resolve));
    Readable.from([Buffer.from(answer)]).pipe(stream);
    await done;
    const text = Buffer.concat(out).toString();
    expect(text).toContain('"name":"mine"');
    expect(text).not.toContain("theirs");
  });

  test("the events get the label filter of the sandbox; the disk use of the engine is refused", () => {
    const plan = planRequest(scope, "GET", `/events?filters=${encodeURIComponent(JSON.stringify({ label: ["sand.broker=s2"], type: ["container"] }))}`, undefined);
    const filters = JSON.parse(new URL(plan.target, "http://x").searchParams.get("filters")!);
    // The labels of a filter all apply: the label of another sandbox and of this one match no object.
    expect(filters.label).toEqual(["sand.broker=s2", "sand.broker=s1"]);
    for (const target of ["/system/df", "/v1.47/system/df?type=image"]) expect(refusal(() => planRequest(scope, "GET", target, undefined)).status).toBe(403);
  });

  test("streamError reads the error of a pull", () => {
    expect(streamError(Buffer.from('{"status":"Pulling"}\n{"errorDetail":{"message":"denied"},"error":"denied"}\n'))).toBe("denied");
    expect(streamError(Buffer.from('{"status":"Done"}\n'))).toBeNull();
  });
});

describe("BuildKit: the request handler with a fake engine", () => {
  interface Seen {
    method: string;
    path: string;
    search: string;
    body: Buffer;
  }
  const seen: Seen[] = [];
  /** The builder container of the fake engine (null: none). */
  let builder: { labels: Record<string, string>; running: boolean } | null = null;
  let hasImage = false;
  /** The engine has the preloaded image (BUILDKIT_LOCAL_IMAGE). */
  let hasLocal = false;
  let pullError: string | null = null;
  /** The start of the builder container waits for this (a slow start), and fails with this message. */
  let startGate: Promise<void> = Promise.resolve();
  /** Called when a start of the builder container reaches the gate. */
  let atGate: () => void = () => {};
  let startError: string | null = null;
  const MIRROR = `sandreg.azurecr.io/moby/buildkit@${BUILDKIT_DIGEST}`;
  /** The content of the archive of the preloaded image in the tests. */
  const PRELOAD = "preload-archive";
  let engine: ReturnType<typeof Bun.serve>;
  let broker: ReturnType<typeof startBroker>;
  let port = 0;

  beforeAll(async () => {
    engine = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const path = decodeURIComponent(url.pathname.replace(/^\/v[\d.]+\//, "/"));
        let body: Buffer;
        try {
          body = Buffer.from(await request.arrayBuffer());
        } catch {
          return new Response("", { status: 400 });
        }
        const record = () => seen.push({ method: request.method, path, search: url.search, body });
        if (path === "/info") return Response.json({ SecurityOptions: ["name=seccomp,profile=builtin"] });
        if (request.method === "GET" && path === "/containers/sand-builder-s1/json") {
          if (!builder) return Response.json({ message: "No such container" }, { status: 404 });
          return Response.json({ Id: "b1", Name: "/sand-builder-s1", Config: { Labels: builder.labels, Env: [] }, State: { Running: builder.running } });
        }
        if (request.method === "GET" && path === "/containers/b1/json") {
          return Response.json({ Id: "b1", Name: "/sand-builder-s1", Config: { Labels: builder?.labels ?? {} } });
        }
        if (request.method === "GET" && path === "/containers/c9/json") {
          return Response.json({ Id: "c9", Name: "/sand-s2-web", Config: { Labels: { [LABEL_BROKER]: "s2" } } });
        }
        // The mirror: the engine has no credential for it (as on the Azure Docker host).
        if (request.method === "GET" && path === `/images/${MIRROR}/json`) return Response.json({ message: "No such image" }, { status: 404 });
        if (path === "/images/create" && url.searchParams.get("fromImage") === MIRROR) {
          record();
          return new Response(`{"errorDetail":{"message":"unauthorized"},"error":"unauthorized"}\n`, { status: 200 });
        }
        if (request.method === "GET" && path === `/images/${BUILDKIT_LOCAL_IMAGE}/json`) {
          return hasLocal ? Response.json({ Id: "sha256:local" }) : Response.json({ message: "No such image" }, { status: 404 });
        }
        if (request.method === "GET" && path === `/images/${BUILDKIT_IMAGE}/json`) {
          return hasImage ? Response.json({ Id: "sha256:bk" }) : Response.json({ message: "No such image" }, { status: 404 });
        }
        if (request.method === "GET" && path.startsWith("/exec/") && path.endsWith("/json")) {
          const id = path.split("/")[2];
          return Response.json({ ID: id, ContainerID: id === "x1" ? "b1" : "c9", OpenStdin: true });
        }
        record();
        if (path === "/images/create") {
          if (pullError) return new Response(`{"status":"Pulling"}\n{"errorDetail":{"message":"${pullError}"},"error":"${pullError}"}\n`, { status: 200 });
          hasImage = true;
          return new Response('{"status":"Downloaded"}\n', { status: 200 });
        }
        if (path === "/volumes/create") return Response.json({ Name: "sand-builder-s1" }, { status: 201 });
        if (path === "/containers/create") {
          builder = { labels: JSON.parse(body.toString()).Labels, running: false };
          return Response.json({ Id: "b1", Warnings: [] }, { status: 201 });
        }
        if (path === "/containers/sand-builder-s1/start") {
          atGate();
          await startGate;
          if (startError) return Response.json({ message: startError }, { status: 500 });
          builder!.running = true;
          return new Response(null, { status: 204 });
        }
        if (request.method === "DELETE" && path === "/containers/sand-builder-s1") {
          builder = null;
          return new Response(null, { status: 204 });
        }
        if (path === "/containers/sand-builder-s1/exec") return Response.json({ Id: "x1" }, { status: 201 });
        if (path.startsWith("/exec/")) return new Response("dial", { status: 200 });
        if (path === "/images/load" && body.toString() === PRELOAD) {
          hasLocal = true;
          return new Response(`{"stream":"Loaded image: ${BUILDKIT_LOCAL_IMAGE}\\n"}\n`, { status: 200 });
        }
        if (path === "/images/load") return new Response(`{"stream":"Loaded image: sand.invalid/s1/app:1\\n"}\n`, { status: 200 });
        return Response.json({});
      },
    });
    broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
    port = (await (broker as ReturnType<typeof startBroker>).ready).port!;
  });

  afterAll(() => {
    broker.close();
    engine.stop(true);
  });

  function send(method: string, path: string, headers: string[], body: string | Buffer = "", raw = false): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port }, () => {
        const length = raw ? [] : [`Content-Length: ${Buffer.byteLength(body)}`];
        socket.write(`${method} ${path} HTTP/1.1\r\nHost: docker\r\n${[...headers, ...length, "Connection: close"].join("\r\n")}\r\n\r\n`);
        socket.write(body);
      });
      const chunks: Buffer[] = [];
      socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      socket.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        const end = text.indexOf("\r\n\r\n");
        resolve({ status: Number(text.split(" ")[1]), body: text.slice(end + 4) });
      });
      socket.on("error", reject);
    });
  }
  /** A hijacked stream: the request, then `input` after the answer head; the answer head and the exec frames. */
  function hijack(path: string, body: string, input: Buffer): Promise<{ head: string; stdout: Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port }, () => {
        socket.write(`POST ${path} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${body}`);
      });
      let all = Buffer.alloc(0);
      let sent = false;
      socket.on("data", (chunk) => {
        all = Buffer.concat([all, Buffer.from(chunk)]);
        if (!sent && all.includes("\r\n\r\n")) {
          sent = true;
          socket.write(input);
        }
      });
      socket.on("end", () => {
        const end = all.indexOf("\r\n\r\n");
        let rest = all.subarray(end + 4);
        const out: Buffer[] = [];
        let err = "";
        while (rest.length >= 8) {
          const size = rest.readUInt32BE(4);
          const data = rest.subarray(8, 8 + size);
          if (rest[0] === 1) out.push(data);
          else err += data.toString();
          rest = rest.subarray(8 + size);
        }
        resolve({ head: all.subarray(0, end).toString(), stdout: Buffer.concat(out), stderr: err });
      });
      socket.on("error", reject);
    });
  }
  function h2Frames(bytes: Buffer): { type: number; flags: number; stream: number; payload: Buffer }[] {
    const frames: { type: number; flags: number; stream: number; payload: Buffer }[] = [];
    for (let rest = bytes; rest.length >= 9; ) {
      const length = rest.readUIntBE(0, 3);
      frames.push({ type: rest[3]!, flags: rest[4]!, stream: rest.readUInt32BE(5), payload: rest.subarray(9, 9 + length) });
      rest = rest.subarray(9 + length);
    }
    return frames;
  }
  /**
   * An engine in front of the fake engine: the start of the exec x1 is a hijacked stream, and buildctl echoes each
   * byte that it gets (in stdout frames, and in `echoed`).
   */
  async function echoFront(echoed: Buffer[]): Promise<Server> {
    const front: Server = createServer((socket: Socket) => {
      let head = Buffer.alloc(0);
      const onHead = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) return;
        socket.off("data", onHead);
        const text = head.subarray(0, end).toString();
        if (/^POST \/v[\d.]+\/exec\/x1\/start /.test(text)) {
          const length = Number(/content-length: (\d+)/i.exec(text)?.[1] ?? 0);
          seen.push({ method: "POST", path: "/exec/x1/start", search: "", body: head.subarray(end + 4, end + 4 + length) });
          socket.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
          const echo = (data: Buffer) => {
            if (data.length === 0) return;
            echoed.push(data);
            socket.write(stdFrame(1, data));
          };
          echo(head.subarray(end + 4 + length));
          socket.on("data", (data: Buffer) => echo(Buffer.from(data)));
          return;
        }
        const upstream = connect({ host: "127.0.0.1", port: engine.port! }, () => upstream.write(head));
        socket.pipe(upstream);
        upstream.pipe(socket);
        upstream.on("error", () => socket.destroy());
      };
      socket.on("data", onHead);
      socket.on("error", () => socket.destroy());
    });
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    return front;
  }
  const json = ["Content-Type: application/json"];
  const take = () => seen.splice(0, seen.length).map((entry) => `${entry.method} ${entry.path}${entry.search}`);

  test("the first inspect makes the builder: the pull, the volume, the container, the start; then it is there", async () => {
    take();
    const first = await send("GET", "/v1.47/containers/sand-builder/json", []);
    expect(first.status).toBe(200);
    // A builder to make: the answer at once (there, not running yet); the start goes on.
    expect(JSON.parse(first.body)).toMatchObject({ Name: "/sand-builder", State: { Status: "created", Running: false, Error: "" } });
    await broker.builderIdle();
    expect(take()).toEqual([
      `POST /images/create?fromImage=${encodeURIComponent(BUILDKIT_IMAGE)}`,
      "POST /volumes/create",
      "POST /containers/create?name=sand-builder-s1",
      "POST /containers/sand-builder-s1/start",
    ]);
    expect(builder!.labels[LABEL_BUILDER]).toBe("s1");
    // Running: the answer of the engine.
    const running = await send("GET", "/containers/sand-builder/json", []);
    expect(running.status).toBe(200);
    expect(JSON.parse(running.body)).toMatchObject({ Id: "b1", Name: "/sand-builder", State: { Running: true } });
    expect(take()).toEqual([]);
    // Stopped (the sandbox stopped): a start only.
    builder!.running = false;
    expect((await send("GET", "/containers/sand-builder/json", [])).status).toBe(200);
    expect(take()).toEqual(["POST /containers/sand-builder-s1/start"]);
    // Other settings (an older broker made it): made again; the volume stays.
    builder!.labels = { ...builder!.labels, [LABEL_BUILDER_CONFIG]: "old" };
    expect((await send("GET", "/containers/sand-builder/json", [])).status).toBe(200);
    await broker.builderIdle();
    expect(take()).toEqual(["DELETE /containers/sand-builder-s1?force=1", "POST /volumes/create", "POST /containers/create?name=sand-builder-s1", "POST /containers/sand-builder-s1/start"]);
  });

  test("the exec of buildctl dial-stdio: made with the checked command, and its start is of the sandbox", async () => {
    take();
    const made = await send("POST", "/v1.47/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["buildctl", "dial-stdio"], AttachStdin: true, AttachStdout: true, AttachStderr: true }));
    expect(made.status).toBe(201);
    expect(JSON.parse(made.body)).toEqual({ Id: "x1" });
    const [exec] = seen.splice(0, seen.length);
    expect(exec!.path).toBe("/containers/sand-builder-s1/exec");
    expect(JSON.parse(exec!.body.toString()).Cmd[2]).toEndWith("exec buildctl dial-stdio");
    expect((await send("POST", "/exec/x1/start", json, JSON.stringify({ Detach: false }))).status).toBe(200);
    expect(take()).toEqual(["POST /exec/x1/start"]);
    // An exec of a container of another sandbox: no.
    expect((await send("POST", "/exec/x2/start", json, JSON.stringify({ Detach: false }))).status).toBe(404);
    // Another command in the builder: refused before the engine.
    const refused = await send("POST", "/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["sh"] }));
    expect(refused.status).toBe(403);
    expect(take()).toEqual([]);
  });

  test("an image that the engine cannot pull: the sand: message reaches buildx (the held dial, gRPC)", async () => {
    take();
    builder = null;
    hasImage = false;
    pullError = "connection refused";
    const message = `sand: the BuildKit builder of the sandbox needs the image ${BUILDKIT_IMAGE}, and the engine cannot pull it: connection refused`;
    // docker exec inspects the container first: 200 at once, the builder starts.
    const answer = await send("GET", "/containers/sand-builder/json", []);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ Name: "/sand-builder", State: { Running: false } });
    // The exec create: an exec of the broker, at once (the start goes on).
    const made = await send("POST", "/v1.47/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["buildctl", "dial-stdio"], AttachStdin: true, AttachStdout: true, AttachStderr: true }));
    expect(made.status).toBe(201);
    const id = JSON.parse(made.body).Id as string;
    expect(id).toMatch(/^sand-builder-starting-[0-9a-f]{12}$/);
    // Its start: the SETTINGS of the broker; when the pull fails, the message on stderr, and the gRPC error for each
    // request.
    const stream = await hijack(`/v1.47/exec/${id}/start`, JSON.stringify({ Detach: false, Tty: false }), Buffer.concat([
      Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"),
      h2Frame(0x4, 0, 0),
      h2Frame(0x1, 0x5, 1, Buffer.from([0x83, 0x86])),
      h2Frame(0x6, 0, 0, Buffer.from("12345678")),
      h2Frame(0x7, 0, 0, Buffer.alloc(8)),
    ]));
    expect(stream.head).toContain("HTTP/1.1 101 UPGRADED");
    expect(stream.stderr).toBe(`${message}\n`);
    const frames = h2Frames(stream.stdout);
    expect(frames.map((frame) => [frame.type, frame.flags, frame.stream])).toEqual([[0x4, 0, 0], [0x4, 0x1, 0], [0x1, 0x5, 1], [0x6, 0x1, 0]]);
    expect(frames[2]!.payload.equals(grpcErrorBlock(GRPC_FAILED_PRECONDITION, message))).toBe(true);
    expect(frames[3]!.payload.toString()).toBe("12345678");
    // The inspect of the exec: ended with the code 1; then the broker forgets it.
    const inspected = await send("GET", `/exec/${id}/json`, []);
    expect(JSON.parse(inspected.body)).toMatchObject({ ID: id, Running: false, ExitCode: 1 });
    expect((await send("GET", `/exec/${id}/json`, [])).status).toBe(404);
    await broker.builderIdle();
    expect(take()).toEqual([`POST /images/create?fromImage=${encodeURIComponent(BUILDKIT_IMAGE)}`]);
    // A later inspect shows the message of the failed start (and starts again).
    const later = await send("GET", "/containers/sand-builder/json", []);
    expect(JSON.parse(later.body)).toMatchObject({ Name: "/sand-builder", State: { Running: false, Error: message } });
    await broker.builderIdle();
    take();
    pullError = null;
  });

  test("a builder that fails before its slow part (a stopped builder that cannot start): the sand: message at once", async () => {
    take();
    // The image and a stopped builder of these settings (the start of a stopped builder is not the slow part).
    hasImage = true;
    await send("GET", "/containers/sand-builder/json", []);
    await broker.builderIdle();
    builder!.running = false;
    startError = "the AppArmor profile is missing";
    const message = "sand: the BuildKit builder of the sandbox: the start failed: the AppArmor profile is missing";
    take();
    try {
      // docker exec inspects the container first: 200, with the message.
      const answer = await send("GET", "/containers/sand-builder/json", []);
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body)).toMatchObject({ Name: "/sand-builder", State: { Running: false, Error: message } });
      // The exec create: an exec of the broker (the engine gets nothing but the starts).
      const made = await send("POST", "/v1.47/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["buildctl", "dial-stdio"], AttachStdin: true, AttachStdout: true, AttachStderr: true }));
      expect(made.status).toBe(201);
      const id = JSON.parse(made.body).Id as string;
      expect(id).toMatch(/^sand-builder-failed-[0-9a-f]{12}$/);
      expect(take()).toEqual(["POST /containers/sand-builder-s1/start", "POST /containers/sand-builder-s1/start"]);
      // Its start: the message on stderr, and an HTTP/2 server on stdout that answers each request with the gRPC error.
      const stream = await hijack(`/v1.47/exec/${id}/start`, JSON.stringify({ Detach: false, Tty: false }), Buffer.concat([
        Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"),
        h2Frame(0x4, 0, 0),
        h2Frame(0x1, 0x5, 1, Buffer.from([0x83, 0x86])),
        h2Frame(0x6, 0, 0, Buffer.from("12345678")),
        h2Frame(0x7, 0, 0, Buffer.alloc(8)),
      ]));
      expect(stream.head).toContain("HTTP/1.1 101 UPGRADED");
      expect(stream.stderr).toBe(`${message}\n`);
      const frames = h2Frames(stream.stdout);
      expect(frames.map((frame) => [frame.type, frame.flags, frame.stream])).toEqual([[0x4, 0, 0], [0x4, 0x1, 0], [0x1, 0x5, 1], [0x6, 0x1, 0]]);
      expect(frames[2]!.payload.equals(grpcErrorBlock(GRPC_FAILED_PRECONDITION, message))).toBe(true);
      // The inspect of the exec: ended with the code 1; then the broker forgets it.
      const inspected = await send("GET", `/exec/${id}/json`, []);
      expect(JSON.parse(inspected.body)).toMatchObject({ ID: id, Running: false, ExitCode: 1 });
      expect((await send("GET", `/exec/${id}/json`, [])).status).toBe(404);
      expect(take()).toEqual([]);
    } finally {
      startError = null;
    }
  });

  test("a slow start of the builder (> 20 s on a new Azure Docker host): the dial gets its HTTP/2 handshake at once, and buildkitd its bytes when it runs", async () => {
    take();
    builder = null;
    hasImage = true;
    // The start of the container waits until the test opens the gate: the builder cannot be there before.
    let open: () => void = () => {};
    startGate = new Promise<void>((resolve) => (open = resolve));
    const reached = new Promise<void>((resolve) => (atGate = resolve));
    const echoed: Buffer[] = [];
    const front = await echoFront(echoed);
    const slow = startBroker({ scope, engine: { host: "127.0.0.1", port: (front.address() as { port: number }).port } }, "127.0.0.1:0");
    const own = port;
    port = (await slow.ready).port!;
    try {
      // The inspect and the exec create of `docker exec -i sand-builder buildctl dial-stdio`: at once.
      const inspected = await send("GET", "/v1.47/containers/sand-builder/json", []);
      expect(JSON.parse(inspected.body)).toMatchObject({ Name: "/sand-builder", State: { Status: "created", Running: false } });
      const made = await send("POST", "/v1.47/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["buildctl", "dial-stdio"], AttachStdin: true, AttachStdout: true, AttachStderr: true }));
      expect(made.status).toBe(201);
      const id = JSON.parse(made.body).Id as string;
      expect(id).toMatch(/^sand-builder-starting-[0-9a-f]{12}$/);
      const running = await send("GET", `/v1.47/exec/${id}/json`, []);
      expect(JSON.parse(running.body)).toMatchObject({ ID: id, Running: true });

      // The start of the exec: the SETTINGS of an HTTP/2 server at once (the gRPC client is connected).
      const socket = connect({ host: "127.0.0.1", port });
      let all = Buffer.alloc(0);
      const waiters: { done: () => boolean; resolve: () => void }[] = [];
      const until = (done: () => boolean) => new Promise<void>((resolve) => (done() ? resolve() : waiters.push({ done, resolve })));
      socket.on("data", (chunk) => {
        all = Buffer.concat([all, Buffer.from(chunk)]);
        for (const waiter of waiters.splice(0)) if (waiter.done()) waiter.resolve();
        else waiters.push(waiter);
      });
      const startBody = JSON.stringify({ Detach: false, Tty: false });
      socket.write(`POST /v1.47/exec/${id}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${startBody.length}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${startBody}`);
      const stdout = () => {
        const end = all.indexOf("\r\n\r\n");
        const out: Buffer[] = [];
        for (let rest = end < 0 ? Buffer.alloc(0) : all.subarray(end + 4); rest.length >= 8 && rest.length >= 8 + rest.readUInt32BE(4); rest = rest.subarray(8 + rest.readUInt32BE(4))) {
          if (rest[0] === 1) out.push(rest.subarray(8, 8 + rest.readUInt32BE(4)));
        }
        return Buffer.concat(out);
      };
      await until(() => stdout().length >= 9);
      expect(all.toString()).toStartWith("HTTP/1.1 101 UPGRADED");
      expect(stdout().equals(h2Frame(0x4, 0, 0))).toBe(true);
      // The client: its preface and SETTINGS, the ACK of the SETTINGS of the broker, a request. The builder is not there
      // (the gate is closed): the broker keeps them.
      const preface = Buffer.concat([Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), h2Frame(0x4, 0, 0, Buffer.from([0, 4, 0, 0x10, 0, 0])), h2Frame(0x8, 0, 0, Buffer.from([0, 0x0f, 0, 1]))]);
      const request = h2Frame(0x1, 0x4, 1, Buffer.from([0x83, 0x86]));
      socket.write(Buffer.concat([preface, h2Frame(0x4, 0x1, 0), request]));
      await reached;
      expect(take()).toEqual(["POST /volumes/create", "POST /containers/create?name=sand-builder-s1", "POST /containers/sand-builder-s1/start"]);
      expect(echoed).toEqual([]);

      // The builder runs: the exec of the engine (the checked command), its start, and buildctl gets the kept bytes with
      // no ACK of the SETTINGS of the broker; its answer comes back on the same stream.
      open();
      const expected = Buffer.concat([preface, request]);
      await until(() => stdout().length >= 9 + expected.length);
      expect(Buffer.concat(echoed).equals(expected)).toBe(true);
      expect(stdout().subarray(9).equals(expected)).toBe(true);
      const calls = seen.splice(0, seen.length);
      expect(calls.map((entry) => `${entry.method} ${entry.path}`)).toEqual(["POST /containers/sand-builder-s1/exec", "POST /exec/x1/start"]);
      expect(JSON.parse(calls[0]!.body.toString()).Cmd[2]).toEndWith("exec buildctl dial-stdio");
      expect(JSON.parse(calls[1]!.body.toString())).toEqual({ Detach: false, Tty: false });
      // Later bytes go on as they are (the ACK of the SETTINGS of buildkitd too).
      const later = Buffer.concat([h2Frame(0x4, 0x1, 0), h2Frame(0x0, 0x1, 1, Buffer.from("data"))]);
      socket.write(later);
      await until(() => stdout().length >= 9 + expected.length + later.length);
      expect(Buffer.concat(echoed).equals(Buffer.concat([expected, later]))).toBe(true);
      // The inspect of the exec is the one of the engine, with the ID of the broker.
      const inspectedExec = await send("GET", `/v1.47/exec/${id}/json`, []);
      expect(JSON.parse(inspectedExec.body)).toMatchObject({ ID: id, ContainerID: "b1" });
      socket.destroy();
      // A later dial: the builder runs, the exec of the engine (no exec of the broker).
      const again = await send("POST", "/v1.47/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["buildctl", "dial-stdio"], AttachStdin: true, AttachStdout: true, AttachStderr: true }));
      expect(JSON.parse(again.body)).toEqual({ Id: "x1" });
    } finally {
      open();
      startGate = Promise.resolve();
      atGate = () => {};
      await slow.builderIdle();
      port = own;
      slow.close();
      front.close();
      take();
    }
  });

  test("the two layers of the held dial (a cold Docker host, then a slow builder): one SETTINGS for the client, buildkitd gets no ACK", async () => {
    take();
    builder = null;
    hasImage = true;
    let open: () => void = () => {};
    startGate = new Promise<void>((resolve) => (open = resolve));
    const reached = new Promise<void>((resolve) => (atGate = resolve));
    const echoed: Buffer[] = [];
    const front = await echoFront(echoed);
    const slow = startBroker({ scope, engine: { host: "127.0.0.1", port: (front.address() as { port: number }).port } }, "127.0.0.1:0");
    const brokerPort = (await slow.ready).port!;
    // The tunnel client of the sandbox (the held dial) to this broker; its Docker host starts until `host` opens.
    const host = gate();
    const tunnel = serveTunnel({ host: "127.0.0.1", port: 0, dialer: fakeDialer(() => brokerPort, () => host.promise, true), heldDial: { graceMs: 0 } });
    const own = port;
    port = tunnel.port;
    try {
      // The dial of buildx: answered by the tunnel (the Docker host is cold).
      const made = await send("POST", "/v1.47/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["buildctl", "dial-stdio"], AttachStdin: true, AttachStdout: true, AttachStderr: true }));
      const id = JSON.parse(made.body).Id as string;
      expect(id).toMatch(/^sand-dial-held-[0-9a-f]{12}$/);
      const socket = connect({ host: "127.0.0.1", port });
      let all = Buffer.alloc(0);
      const waiters: { done: () => boolean; resolve: () => void }[] = [];
      const until = (done: () => boolean) => new Promise<void>((resolve) => (done() ? resolve() : waiters.push({ done, resolve })));
      socket.on("data", (chunk) => {
        all = Buffer.concat([all, Buffer.from(chunk)]);
        for (const waiter of waiters.splice(0)) if (waiter.done()) waiter.resolve();
        else waiters.push(waiter);
      });
      const startBody = JSON.stringify({ Detach: false, Tty: false });
      socket.write(`POST /v1.47/exec/${id}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${startBody.length}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${startBody}`);
      const stdout = () => {
        const end = all.indexOf("\r\n\r\n");
        const out: Buffer[] = [];
        for (let rest = end < 0 ? Buffer.alloc(0) : all.subarray(end + 4); rest.length >= 8 && rest.length >= 8 + rest.readUInt32BE(4); rest = rest.subarray(8 + rest.readUInt32BE(4))) {
          if (rest[0] === 1) out.push(rest.subarray(8, 8 + rest.readUInt32BE(4)));
        }
        return Buffer.concat(out);
      };
      await until(() => stdout().length >= 9);
      expect(stdout().equals(h2Frame(0x4, 0, 0))).toBe(true);
      const preface = Buffer.concat([Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), h2Frame(0x4, 0, 0, Buffer.from([0, 4, 0, 0x10, 0, 0]))]);
      const request = h2Frame(0x1, 0x4, 1, Buffer.from([0x83, 0x86]));
      socket.write(Buffer.concat([preface, h2Frame(0x4, 0x1, 0), request]));
      // The Docker host runs: the broker gets the dial (X-Sand-Dial: answered) and holds it while the builder starts.
      host.open();
      await reached;
      expect(take()).toEqual(["POST /volumes/create", "POST /containers/create?name=sand-builder-s1", "POST /containers/sand-builder-s1/start"]);
      // The builder runs: buildctl gets the kept bytes with no ACK; the client got one SETTINGS only (of the tunnel).
      open();
      const expected = Buffer.concat([preface, request]);
      await until(() => stdout().length >= 9 + expected.length);
      expect(Buffer.concat(echoed).equals(expected)).toBe(true);
      expect(stdout().equals(Buffer.concat([h2Frame(0x4, 0, 0), expected]))).toBe(true);
      expect(seen.splice(0, seen.length).map((entry) => `${entry.method} ${entry.path}`)).toEqual(["POST /containers/sand-builder-s1/exec", "POST /exec/x1/start"]);
      // The ACK of the SETTINGS of buildkitd goes on to buildkitd (no layer takes it out).
      const later = Buffer.concat([h2Frame(0x4, 0x1, 0), h2Frame(0x0, 0x1, 1, Buffer.from("data"))]);
      socket.write(later);
      await until(() => stdout().length >= 9 + expected.length + later.length);
      expect(Buffer.concat(echoed).equals(Buffer.concat([expected, later]))).toBe(true);
      socket.destroy();
    } finally {
      host.open();
      open();
      startGate = Promise.resolve();
      atGate = () => {};
      await slow.builderIdle();
      port = own;
      tunnel.stop(true);
      slow.close();
      front.close();
      take();
    }
  });

  test("X-Sand-Dial: answered (the tunnel of the sandbox sent the SETTINGS): a failed builder gives no second SETTINGS", async () => {
    take();
    builder = null;
    hasImage = false;
    pullError = "connection refused";
    const message = `sand: the BuildKit builder of the sandbox needs the image ${BUILDKIT_IMAGE}, and the engine cannot pull it: connection refused`;
    try {
      const made = await send("POST", "/v1.47/containers/sand-builder/exec", json, JSON.stringify({ Cmd: ["buildctl", "dial-stdio"], AttachStdin: true, AttachStdout: true, AttachStderr: true }));
      const id = JSON.parse(made.body).Id as string;
      const stream = await new Promise<{ stdout: Buffer; stderr: string }>((resolve, reject) => {
        const body = JSON.stringify({ Detach: false, Tty: false });
        const socket = connect({ host: "127.0.0.1", port }, () => {
          socket.write(`POST /v1.47/exec/${id}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nX-Sand-Dial: answered\r\n\r\n${body}`);
          // The kept bytes of the tunnel: no ACK (the tunnel took out the ACK of its own SETTINGS).
          socket.write(Buffer.concat([Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), h2Frame(0x4, 0, 0), h2Frame(0x1, 0x5, 1, Buffer.from([0x83, 0x86])), h2Frame(0x7, 0, 0, Buffer.alloc(8))]));
        });
        let all = Buffer.alloc(0);
        socket.on("data", (chunk) => (all = Buffer.concat([all, Buffer.from(chunk)])));
        socket.on("end", () => {
          const out: Buffer[] = [];
          let err = "";
          for (let rest = all.subarray(all.indexOf("\r\n\r\n") + 4); rest.length >= 8; rest = rest.subarray(8 + rest.readUInt32BE(4))) {
            const data = rest.subarray(8, 8 + rest.readUInt32BE(4));
            if (rest[0] === 1) out.push(data);
            else err += data.toString();
          }
          resolve({ stdout: Buffer.concat(out), stderr: err });
        });
        socket.on("error", reject);
      });
      expect(stream.stderr).toBe(`${message}\n`);
      // The ACK of the client's SETTINGS and the gRPC error; no SETTINGS of the broker.
      const frames = h2Frames(stream.stdout);
      expect(frames.map((frame) => [frame.type, frame.flags, frame.stream])).toEqual([[0x4, 0x1, 0], [0x1, 0x5, 1]]);
      expect(frames[1]!.payload.equals(grpcErrorBlock(GRPC_FAILED_PRECONDITION, message))).toBe(true);
      await broker.builderIdle();
    } finally {
      pullError = null;
      take();
    }
  });

  test("a mirror that the engine cannot pull: the builder uses the pinned Docker Hub image (the same content)", async () => {
    take();
    builder = null;
    hasImage = false;
    const mirrored = startBroker({ scope: { ...scope, builder: { ...DEFAULT_BUILDER, image: MIRROR } }, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
    const own = port;
    port = (await mirrored.ready).port!;
    try {
      expect((await send("GET", "/containers/sand-builder/json", [])).status).toBe(200);
      await mirrored.builderIdle();
      const calls = seen.splice(0, seen.length);
      expect(calls.map((entry) => `${entry.method} ${entry.path}${entry.search}`)).toEqual([
        `POST /images/create?fromImage=${encodeURIComponent(MIRROR)}`,
        `POST /images/create?fromImage=${encodeURIComponent(BUILDKIT_IMAGE)}`,
        "POST /volumes/create",
        "POST /containers/create?name=sand-builder-s1",
        "POST /containers/sand-builder-s1/start",
      ]);
      expect(JSON.parse(calls[3]!.body.toString()).Image).toBe(BUILDKIT_IMAGE);
      // The builder on the fallback has the settings of the mirror: no new builder at the next request.
      expect((await send("GET", "/containers/sand-builder/json", [])).status).toBe(200);
      expect(take()).toEqual([]);
      // Neither can be pulled: one message with both.
      builder = null;
      hasImage = false;
      pullError = "connection refused";
      await send("GET", "/containers/sand-builder/json", []);
      await mirrored.builderIdle();
      // The next inspect shows the message of that start.
      const answer = await send("GET", "/containers/sand-builder/json", []);
      await mirrored.builderIdle();
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.body).State.Error).toBe(
        `sand: the BuildKit builder of the sandbox needs the image ${MIRROR}, and the engine cannot pull it: ${MIRROR}: unauthorized; ${BUILDKIT_IMAGE}: connection refused`,
      );
      take();
    } finally {
      pullError = null;
      port = own;
      mirrored.close();
    }
  });

  test("the preloaded builder image (an Azure Docker host): loaded from its archive once, no pull; the builder runs it", async () => {
    take();
    builder = null;
    hasImage = false;
    hasLocal = false;
    const dir = mkdtempSync(join(tmpdir(), "sand-preload-"));
    const archive = join(dir, "buildkit-image.tar.gz");
    writeFileSync(archive, PRELOAD);
    const own = port;
    /** An inspect of the builder, and the end of the start that it began. */
    let inspect: () => Promise<void> = async () => {};
    const withArchive = async (settings: typeof DEFAULT_BUILDER, run: () => Promise<void>) => {
      const other = startBroker({ scope: { ...scope, builder: settings }, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
      port = (await other.ready).port!;
      inspect = async () => {
        expect((await send("GET", "/containers/sand-builder/json", [])).status).toBe(200);
        await other.builderIdle();
      };
      try {
        await run();
      } finally {
        port = own;
        other.close();
      }
    };
    try {
      await withArchive({ ...DEFAULT_BUILDER, archive }, async () => {
        await inspect();
        const calls = seen.splice(0, seen.length);
        expect(calls.map((entry) => `${entry.method} ${entry.path}${entry.search}`)).toEqual([
          "POST /images/load?quiet=1",
          "POST /volumes/create",
          "POST /containers/create?name=sand-builder-s1",
          "POST /containers/sand-builder-s1/start",
        ]);
        expect(JSON.parse(calls[2]!.body.toString()).Image).toBe(BUILDKIT_LOCAL_IMAGE);
        // The settings hash counts the digest: the same builder as with a pull, no new builder.
        expect(builder!.labels[LABEL_BUILDER_CONFIG]).toBe((builderContainer(scope, DEFAULT_BUILDER, null).Labels as Record<string, string>)[LABEL_BUILDER_CONFIG]);
        // A new builder: the engine has the image, no load and no pull.
        builder = null;
        await inspect();
        expect(take()).toEqual(["POST /volumes/create", "POST /containers/create?name=sand-builder-s1", "POST /containers/sand-builder-s1/start"]);
      });
      // The mirror of a deployment (the same digest): the archive too.
      builder = null;
      hasLocal = false;
      await withArchive({ ...DEFAULT_BUILDER, image: MIRROR, archive }, async () => {
        await inspect();
        expect(take()[0]).toBe("POST /images/load?quiet=1");
      });
      // The archive is missing: the pull, as before.
      builder = null;
      hasLocal = false;
      await withArchive({ ...DEFAULT_BUILDER, archive: join(dir, "none.tar.gz") }, async () => {
        await inspect();
        expect(take()[0]).toBe(`POST /images/create?fromImage=${encodeURIComponent(BUILDKIT_IMAGE)}`);
      });
      // Another image (another digest): the archive is not of it; the engine looks for that image (no load).
      builder = null;
      hasLocal = false;
      const other = `moby/buildkit@sha256:${"1".repeat(64)}`;
      await withArchive({ ...DEFAULT_BUILDER, image: other, archive }, async () => {
        await inspect();
        const calls = take();
        expect(calls[0]).toBe(`GET /images/${other}/json`);
        expect(calls).not.toContain("POST /images/load?quiet=1");
        expect(hasLocal).toBe(false);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      builder = null;
      hasImage = false;
      hasLocal = false;
      take();
    }
  });

  test("docker load: the engine gets the archive with the names of the sandbox, chunked; the answer has the short names", async () => {
    take();
    const archive = tar([
      { name: "blobs/sha256/l", data: LAYER },
      { name: "manifest.json", data: MANIFEST },
    ]);
    const answer = await send("POST", "/v1.47/images/load?quiet=1", ["Content-Type: application/x-tar"], archive);
    expect(answer.status).toBe(200);
    expect(answer.body).toContain("Loaded image: app:1");
    const [load] = seen.splice(0, seen.length);
    expect(`${load!.path}${load!.search}`).toBe("/images/load?quiet=1");
    const entries = untar(load!.body);
    expect(entries[0]!.data.equals(LAYER)).toBe(true);
    expect(JSON.parse(entries[1]!.data.toString())[0].RepoTags).toEqual(["sand.invalid/s1/app:1", "sand.invalid/s1/ghcr.io/org/tool:2"]);
    // A chunked request body (the Docker CLI streams the archive).
    const chunked = Buffer.concat([Buffer.from(`${archive.length.toString(16)}\r\n`), archive, Buffer.from("\r\n0\r\n\r\n")]);
    const again = await send("POST", "/images/load", ["Content-Type: application/x-tar", "Transfer-Encoding: chunked"], chunked, true);
    expect(again.status).toBe(200);
    expect(JSON.parse(untar(seen.splice(0, seen.length)[0]!.body)[1]!.data.toString())[0].RepoTags[0]).toBe("sand.invalid/s1/app:1");
  });

  test("docker load of a refused archive: a sand: message, and the engine loads nothing", async () => {
    take();
    const archive = tar([
      { name: "blobs/sha256/l", data: LAYER },
      { name: "manifest.json", data: JSON.stringify([{ RepoTags: ["sand.invalid/s2/theirs:1"] }]) },
    ]);
    const answer = await send("POST", "/images/load", ["Content-Type: application/x-tar"], archive);
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).message).toStartWith("sand: docker load: ");
    expect(take()).toEqual([]);
    const gz = await send("POST", "/images/load", ["Content-Type: application/x-tar"], Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0]), archive]));
    expect(gz.status).toBe(403);
    expect(JSON.parse(gz.body).message).toContain("decompress");
    expect(take()).toEqual([]);
  });

  test("the builder name is not an object of the agent in other routes", async () => {
    take();
    expect((await send("POST", "/containers/sand-builder/stop", [])).status).toBe(403);
    expect((await send("DELETE", "/containers/sand-builder?force=1", [])).status).toBe(403);
    expect((await send("POST", `/containers/create?name=${BUILDER_NAME}`, json, JSON.stringify({ Image: "alpine" }))).status).toBe(409);
    expect(take()).toEqual([]);
    expect(builderName("s1")).toBe("sand-builder-s1");
  });
});
