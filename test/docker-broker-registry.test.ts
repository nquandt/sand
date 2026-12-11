// The local registry of a sandbox (src/docker-broker/registry.ts; docs/docker-design.md, "The local registry of the
// sandbox"): the name resolution, the namespace check, the configuration of the builder, and the answers with a fake
// engine (a `docker save` archive in the OCI layout).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILDER_CONFIG_DIR, BUILDER_CONFIG_FILE, builderConfig, builderContainer, builderEnvironment, DEFAULT_BUILDER, REGISTRY_MIRRORS } from "../src/docker-broker/builder.ts";
import { isOwnImage, LocalRegistry, localImageName, parseRegistryListen, parseRegistryPath, REGISTRY_PORT } from "../src/docker-broker/registry.ts";
import { REGISTRY_PORT as DIAL_REGISTRY_PORT } from "../src/docker-host/dial.ts";

describe("the names of the local registry", () => {
  test("a tag of a mirrored host resolves to the namespace of the sandbox", () => {
    expect(localImageName("sb1", null, "library/mybase", "latest")).toBe("sand.invalid/sb1/mybase:latest");
    expect(localImageName("sb1", "docker.io", "library/mybase", "latest")).toBe("sand.invalid/sb1/mybase:latest");
    expect(localImageName("sb1", "docker.io", "myorg/app", "1")).toBe("sand.invalid/sb1/myorg/app:1");
    expect(localImageName("sb1", "docker.io", "library/busybox", "1.36")).toBe("sand.invalid/sb1/busybox:1.36");
    expect(localImageName("sb1", "index.docker.io", "library/mybase", "latest")).toBe("sand.invalid/sb1/mybase:latest");
    expect(localImageName("sb1", "ghcr.io", "x/y", "dev")).toBe("sand.invalid/sb1/ghcr.io/x/y:dev");
    expect(localImageName("sb1", "mcr.microsoft.com", "dotnet/sdk", "10.0")).toBe("sand.invalid/sb1/mcr.microsoft.com/dotnet/sdk:10.0");
    expect(localImageName("sb1", "localhost", "x", "latest")).toBe("sand.invalid/sb1/localhost/x:latest");
    expect(localImageName("sb1", "localhost:5000", "app", "1")).toBe("sand.invalid/sb1/localhost__5000/app:1");
  });

  test("no name outside the namespace: reserved hosts and paths, other hosts read as docker.io, bad tags", () => {
    expect(localImageName("sb1", "sand.invalid", "sb2/mybase", "latest")).toBeNull();
    expect(localImageName("sb1", "SAND.INVALID", "sb2/mybase", "latest")).toBeNull();
    expect(localImageName("sb1", "sand-builder.invalid", "moby/buildkit", "v0.35.2-rootless")).toBeNull();
    expect(localImageName("sb1", "docker.io", "sand.invalid/sb2/mybase", "latest")).toBeNull();
    // A host with no dot is a path component for the engine: not the host that the builder asked for.
    expect(localImageName("sb1", "myhost", "app", "1")).toBeNull();
    expect(localImageName("sb1", "docker.io", "library/mybase", "-bad")).toBeNull();
    expect(localImageName("sb1", "docker.io", "Library/MyBase", "latest")).toBeNull();
    expect(localImageName("sb1", "docker.io", "library/mybase", "sha256:" + "a".repeat(64))).toBeNull();
  });

  test("the namespace check: the exact tag, in the namespace of this sandbox", () => {
    expect(isOwnImage("sb1", "sand.invalid/sb1/mybase:latest", ["sand.invalid/sb1/mybase:latest", "other:1"])).toBe(true);
    expect(isOwnImage("sb1", "sand.invalid/sb1/mybase:latest", ["sand.invalid/sb1/mybase:2"])).toBe(false);
    expect(isOwnImage("sb1", "sand.invalid/sb2/mybase:latest", ["sand.invalid/sb2/mybase:latest"])).toBe(false);
    expect(isOwnImage("sb1", "mybase:latest", ["mybase:latest"])).toBe(false);
    expect(isOwnImage("sb1", "sand.invalid/sb1/mybase:latest", null)).toBe(false);
  });

  test("the paths of the distribution API", () => {
    expect(parseRegistryPath("/v2/")).toEqual({ kind: "base" });
    expect(parseRegistryPath("/v2/library/mybase/manifests/latest")).toEqual({ kind: "manifest", name: "library/mybase", reference: "latest" });
    const digest = `sha256:${"b".repeat(64)}`;
    expect(parseRegistryPath(`/v2/a/b/c/blobs/${digest}`)).toEqual({ kind: "blob", name: "a/b/c", reference: digest });
    expect(parseRegistryPath("/v2/library/mybase/blobs/latest")).toBeNull();
    expect(parseRegistryPath("/v2/library/mybase/blobs/uploads/")).toBeNull();
    expect(parseRegistryPath("/v2/_catalog")).toBeNull();
    expect(parseRegistryPath("/v1/x")).toBeNull();
  });

  test("the listen setting", () => {
    expect(parseRegistryListen("5000")).toEqual({ host: "0.0.0.0", port: 5000 });
    expect(parseRegistryListen("gateway:0")).toEqual({ host: "gateway", port: 0 });
    expect(parseRegistryListen("127.0.0.1:5001")).toEqual({ host: "127.0.0.1", port: 5001 });
    expect(() => parseRegistryListen("gateway")).toThrow("SAND_BROKER_REGISTRY_LISTEN");
    expect(REGISTRY_PORT).toBe(DIAL_REGISTRY_PORT);
  });
});

describe("the builder with a local registry", () => {
  const scope = { sandbox: "sb1", network: "net1", nanoCpus: 2e9, memoryBytes: 2 ** 31, pidsLimit: 2048, env: { HTTP_PROXY: "http://sand-proxy:3128", NO_PROXY: "localhost,sand-docker" } };

  test("buildkitd.toml: the local registry first for each mirrored host, plain HTTP", () => {
    const config = builderConfig("sand-docker:5000");
    for (const host of REGISTRY_MIRRORS) expect(config).toContain(`[registry."${host}"]\n  mirrors = ["sand-docker:5000"]`);
    expect(config).toContain(`[registry."sand-docker:5000"]\n  http = true`);
    expect(REGISTRY_MIRRORS).toContain("docker.io");
  });

  test("the builder goes to the local registry directly, not through the proxy", () => {
    expect(builderEnvironment(scope.env, "172.20.0.1:5000")).toEqual({ HTTP_PROXY: "http://sand-proxy:3128", NO_PROXY: "localhost,sand-docker,172.20.0.1", no_proxy: "172.20.0.1" });
    expect(builderEnvironment(scope.env, "sand-docker:5000").NO_PROXY).toBe("localhost,sand-docker");
    expect(builderEnvironment({}, "172.20.0.1:5000")).toEqual({});
    expect(builderEnvironment(scope.env)).toBe(scope.env);
  });

  test("the container: --config, and a new settings hash (the builder is made again; its volume stays)", () => {
    const without = builderContainer(scope, DEFAULT_BUILDER, null);
    const withRegistry = builderContainer(scope, { ...DEFAULT_BUILDER, registry: "sand-docker:5000" }, null);
    const other = builderContainer(scope, { ...DEFAULT_BUILDER, registry: "172.20.0.1:5000" }, null);
    expect(without.Cmd).not.toContain(`--config=${BUILDER_CONFIG_DIR}/${BUILDER_CONFIG_FILE}`);
    expect(withRegistry.Cmd).toContain(`--config=${BUILDER_CONFIG_DIR}/${BUILDER_CONFIG_FILE}`);
    const hash = (body: Record<string, unknown>) => (body.Labels as Record<string, string>)["sand.builder.config"];
    expect(hash(withRegistry)).not.toBe(hash(without));
    expect(hash(other)).not.toBe(hash(withRegistry));
    expect((withRegistry.HostConfig as { Mounts: unknown[] }).Mounts).toEqual((without.HostConfig as { Mounts: unknown[] }).Mounts);
  });
});

/** A tar archive (ustar) of files. */
function tar(files: [string, Buffer][]): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of files) {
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
    parts.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const sha = (data: Buffer) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

describe("the answers of the local registry (a fake engine)", () => {
  const layer = Buffer.from("layer-content-".repeat(100));
  const config = Buffer.from(JSON.stringify({ architecture: "amd64", os: "linux", rootfs: { type: "layers", diff_ids: [sha(layer)] } }));
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: sha(config), size: config.length },
    layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar", digest: sha(layer), size: layer.length }],
  }));
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: sha(manifest), size: manifest.length }] }));
  const blob = (data: Buffer): [string, Buffer] => [`blobs/sha256/${sha(data).slice(7)}`, data];
  const archive = tar([blob(layer), blob(config), blob(manifest), ["index.json", index], ["oci-layout", Buffer.from('{"imageLayoutVersion":"1.0.0"}')]]);
  // An image whose layer does not have its digest: the registry does not serve it.
  const bad = tar([[`blobs/sha256/${sha(layer).slice(7)}`, Buffer.from("not the layer")], blob(config), blob(manifest), ["index.json", index]]);
  const IMAGE_ID = `sha256:${"1".repeat(64)}`;
  const BAD_ID = `sha256:${"2".repeat(64)}`;
  const saves: string[] = [];
  let engine: ReturnType<typeof Bun.serve>;
  let dir = "";
  let one: LocalRegistry;
  let two: LocalRegistry;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sand-registry-test-"));
    const images: Record<string, { Id: string; RepoTags: string[] }> = {
      "sand.invalid/sb1/mybase:latest": { Id: IMAGE_ID, RepoTags: ["sand.invalid/sb1/mybase:latest", "sand.invalid/sb1/busybox:1.36"] },
      "sand.invalid/sb1/busybox:1.36": { Id: IMAGE_ID, RepoTags: ["sand.invalid/sb1/mybase:latest", "sand.invalid/sb1/busybox:1.36"] },
      "sand.invalid/sb1/broken:latest": { Id: BAD_ID, RepoTags: ["sand.invalid/sb1/broken:latest"] },
      // The engine answers a name with an image that does not have it (as a lookup by another form of the name).
      "sand.invalid/sb1/odd:latest": { Id: IMAGE_ID, RepoTags: ["sand.invalid/sb2/odd:latest"] },
      "sand.invalid/sb2/theirs:latest": { Id: IMAGE_ID, RepoTags: ["sand.invalid/sb2/theirs:latest"] },
    };
    engine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const parts = new URL(request.url).pathname.split("/").map(decodeURIComponent);
        if (parts[1] === "containers" && parts[3] === "json") {
          const sandbox = /^sand-builder-(sb\d)$/.exec(parts[2]!)?.[1];
          if (!sandbox) return new Response("{}", { status: 404 });
          return Response.json({ Name: `/${parts[2]}`, Config: { Labels: { "sand.builder": sandbox } }, NetworkSettings: { Networks: { [`net-${sandbox}`]: { IPAddress: "127.0.0.1" } } } });
        }
        if (parts[1] === "images" && parts[3] === "json") {
          const found = images[parts[2]!];
          return found ? Response.json(found) : new Response("{}", { status: 404 });
        }
        if (parts[1] === "images" && parts[3] === "get") {
          saves.push(parts[2]!);
          return new Response(parts[2] === IMAGE_ID ? archive : bad, { headers: { "content-type": "application/x-tar" } });
        }
        return new Response("{}", { status: 404 });
      },
    });
    const options = (sandbox: string) => ({ engine: { host: "127.0.0.1", port: engine.port }, sandbox, network: `net-${sandbox}`, cacheDir: join(dir, sandbox), cacheBytes: 1024 * 1024 });
    one = new LocalRegistry(options("sb1"));
    two = new LocalRegistry(options("sb2"));
  });

  afterAll(() => {
    engine.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const get = (registry: LocalRegistry, path: string, init: RequestInit = {}, from = "127.0.0.1") => registry.handle(new Request(`http://registry${path}`, init), from);

  test("a tag of the sandbox: the manifest of the save, then its blobs; one save per image ID", async () => {
    expect((await get(one, "/v2/")).status).toBe(200);
    const head = await get(one, "/v2/library/mybase/manifests/latest?ns=docker.io", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("docker-content-digest")).toBe(sha(manifest));
    expect(head.headers.get("content-type")).toBe("application/vnd.oci.image.manifest.v1+json");
    expect(await head.text()).toBe("");
    const answer = await get(one, "/v2/library/mybase/manifests/latest?ns=docker.io");
    expect(Buffer.from(await answer.arrayBuffer()).equals(manifest)).toBe(true);
    // The same image under a name that shadows a Docker Hub name.
    const shadow = await get(one, "/v2/library/busybox/manifests/1.36?ns=docker.io");
    expect(shadow.headers.get("docker-content-digest")).toBe(sha(manifest));
    expect(saves.filter((id) => id === IMAGE_ID)).toHaveLength(1);
    const layerAnswer = await get(one, `/v2/library/mybase/blobs/${sha(layer)}?ns=docker.io`);
    expect(layerAnswer.status).toBe(200);
    expect(Buffer.from(await layerAnswer.arrayBuffer()).equals(layer)).toBe(true);
    const range = await get(one, `/v2/library/mybase/blobs/${sha(layer)}`, { headers: { range: "bytes=10-" } });
    expect(range.status).toBe(206);
    expect(Buffer.from(await range.arrayBuffer()).equals(layer.subarray(10))).toBe(true);
    const byDigest = await get(one, `/v2/library/mybase/manifests/${sha(manifest)}`);
    expect(byDigest.headers.get("content-type")).toBe("application/vnd.oci.image.manifest.v1+json");
    expect((await get(one, `/v2/library/mybase/blobs/${sha(config)}`)).status).toBe(200);
  });

  test("404 for a name that the sandbox does not have (the builder goes on to the registry)", async () => {
    expect((await get(one, "/v2/library/alpine/manifests/latest?ns=docker.io")).status).toBe(404);
    expect((await get(one, "/v2/sb2/theirs/manifests/latest?ns=sand.invalid")).status).toBe(404);
    expect((await get(one, "/v2/library/odd/manifests/latest")).status).toBe(404);
    expect((await get(one, `/v2/library/alpine/blobs/sha256:${"9".repeat(64)}`)).status).toBe(404);
  });

  test("a blob that does not have its digest: the image is not served", async () => {
    const answer = await get(one, "/v2/library/broken/manifests/latest");
    expect(answer.status).toBe(404);
  });

  test("another sandbox: not its images, not the blobs of the first; another address: 403; read only", async () => {
    expect((await get(two, "/v2/library/mybase/manifests/latest?ns=docker.io")).status).toBe(404);
    expect((await get(two, `/v2/library/mybase/blobs/${sha(layer)}`)).status).toBe(404);
    expect((await get(two, "/v2/library/theirs/manifests/latest")).status).toBe(200);
    const other = await get(one, "/v2/library/mybase/manifests/latest", {}, "10.1.2.3");
    expect(other.status).toBe(403);
    expect(await other.text()).toContain("only the BuildKit builder of the sandbox");
    expect((await get(one, "/v2/library/mybase/manifests/latest", { method: "PUT", body: "{}" })).status).toBe(405);
    expect((await get(one, "/v2/library/mybase/blobs/uploads/", { method: "POST" })).status).toBe(405);
  });
});
