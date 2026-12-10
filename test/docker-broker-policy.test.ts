// The policy of the Docker broker for volumes with a driver, exec, update, images, the case of field names and
// encoded paths (the security fixes of 2026-12-09), and the image names, BuildKit, network create, the build cache
// and existing volumes (the follow-ups). Unit tests of planRequest, and a fake engine for the checks that
// the request handler makes (the body type and the owner of an image). No real engine, no timers.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { type BrokerScope, checkExistingVolume, LABEL_BROKER, LABEL_SANDBOX, Refusal, planRequest, rewriteAnswer, startBroker } from "../src/docker-broker/broker.ts";
import { familiarName, namespaceOf, parseImageName, sandboxImage, visibleImage, visibleImages } from "../src/docker-broker/images.ts";

const scope: BrokerScope = {
  sandbox: "s1",
  network: "sand-box-g1",
  nanoCpus: 2e9,
  memoryBytes: 2048 * 1024 * 1024,
  pidsLimit: 2048,
  env: {},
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

/** A create through planRequest: the field names get their case first, as for a request. */
const host = (hostConfig: Record<string, unknown>) => planRequest(scope, "POST", "/containers/create", { Image: "alpine", HostConfig: hostConfig }).container!;
const hostOf = (plan: { body: Record<string, unknown> }) => plan.body.HostConfig as Record<string, unknown>;

describe("docker broker policy: volumes with a driver (H1)", () => {
  test("a new volume: only the local driver, with no driver options", () => {
    const opts = { type: "none", o: "bind", device: "/" };
    for (const spec of [
      { Name: "x", DriverOpts: opts },
      { Name: "x", Driver: "local", DriverOpts: opts },
      { Name: "x", DriverOpts: { type: "nfs" } },
      { Name: "x", Driver: "some-plugin" },
      { Name: "x", driveropts: opts },
      { Name: "x", driver: "some-plugin" },
    ]) {
      const error = refusal(() => planRequest(scope, "POST", "/volumes/create", spec));
      expect(error.status).toBe(403);
      expect(error.message).toMatch(/volume driver/);
    }
    expect(refusal(() => planRequest(scope, "POST", "/volumes/create", { Name: "x", ClusterVolumeSpec: {} })).status).toBe(403);
  });

  test("a plain named volume still works (no driver, the local driver, empty options)", () => {
    for (const spec of [{ Name: "data" }, { Name: "data", Driver: "local" }, { Name: "data", Driver: "", DriverOpts: {} }, { Name: "data", DriverOpts: null }]) {
      const plan = planRequest(scope, "POST", "/volumes/create", spec);
      expect(plan.body).toMatchObject({ Name: "sand-s1-data", Labels: { [LABEL_SANDBOX]: "s1", [LABEL_BROKER]: "s1" } });
      expect(plan.json).toBe(true);
    }
  });

  test("a volume mount with a driver or driver options is refused (named and anonymous, any case)", () => {
    const options = { Options: { type: "none", o: "bind", device: "/" } };
    for (const mount of [
      { Type: "volume", Source: "x", Target: "/h", VolumeOptions: { DriverConfig: options } },
      { Type: "volume", Source: "", Target: "/h", VolumeOptions: { DriverConfig: options } },
      { Type: "volume", Target: "/h", VolumeOptions: { DriverConfig: { Name: "local", ...options } } },
      { Type: "volume", Source: "x", Target: "/h", VolumeOptions: { DriverConfig: { Name: "some-plugin" } } },
      { type: "volume", source: "x", target: "/h", volumeoptions: { driverconfig: { options: { device: "/" } } } },
    ]) {
      const error = refusal(() => host({ Mounts: [mount] }));
      expect(error.status).toBe(403);
      expect(error.message).toMatch(/volume driver/);
    }
  });

  test("a volume mount with no driver still works; the sand. labels of the agent go", () => {
    const plan = host({
      Mounts: [
        { Type: "volume", Source: "cache", Target: "/cache", VolumeOptions: { NoCopy: true, Labels: { "sand.broker": "other", keep: "1" } } },
        { Type: "volume", Source: "", Target: "/anon" },
        { Type: "volume", Source: "d", Target: "/d", VolumeOptions: { DriverConfig: { Name: "local" } } },
      ],
    });
    const mounts = hostOf(plan).Mounts as Record<string, unknown>[];
    expect(mounts[0]).toEqual({ Type: "volume", Source: "sand-s1-cache", Target: "/cache", VolumeOptions: { NoCopy: true, Labels: { keep: "1" } } });
    expect(mounts[1]).toEqual({ Type: "volume", Source: "", Target: "/anon" });
    expect(plan.volumes).toEqual(["sand-s1-cache", "sand-s1-d"]);
  });

  test("--volume-driver: only the local driver; a named volume in Binds still works", () => {
    expect(refusal(() => host({ VolumeDriver: "some-plugin", Binds: ["x:/x"] })).message).toMatch(/volume driver/);
    expect(refusal(() => planRequest(scope, "POST", "/containers/create", { HostConfig: { volumedriver: "some-plugin" } })).status).toBe(403);
    const plan = host({ VolumeDriver: "local", Binds: ["data:/data:ro"] });
    expect(hostOf(plan).Binds).toEqual(["sand-s1-data:/data:ro"]);
  });
});

describe("docker broker policy: the case of field names", () => {
  test("a policy field in another case is read as the engine reads it", () => {
    for (const [hostConfig, text] of [
      [{ privileged: true }, "privileged"],
      [{ PRIVILEGED: true }, "privileged"],
      [{ capadd: ["SYS_ADMIN"] }, "capabilities"],
      [{ pidmode: "host" }, "PID"],
      [{ binds: ["/:/host"] }, "bind mounts"],
      [{ mounts: [{ type: "bind", source: "/", target: "/h" }] }, "bind mounts"],
    ] as [Record<string, unknown>, string][]) {
      const error = refusal(() => planRequest(scope, "POST", "/containers/create", { Image: "alpine", HostConfig: hostConfig }));
      expect(error.status).toBe(403);
      expect(error.message).toContain(text);
    }
    expect(refusal(() => planRequest(scope, "POST", "/containers/create", { Image: "alpine", hostconfig: { Privileged: true } })).status).toBe(403);
  });

  test("a field in two cases, or a field name that is not ASCII, is refused", () => {
    expect(refusal(() => planRequest(scope, "POST", "/containers/create", { HostConfig: { Privileged: false, privileged: true } })).status).toBe(400);
    expect(refusal(() => planRequest(scope, "POST", "/containers/create", { HostConfig: { "Pr\u0130vileged": true } })).status).toBe(400);
    expect(refusal(() => planRequest(scope, "POST", "/containers/create", { HostConfig: { "Bind\u017f": ["/:/h"] } })).status).toBe(400);
  });

  test("the keys of a map (labels, ports, networks) stay as they are; a stripped field in another case goes too", () => {
    const plan = planRequest(scope, "POST", "/containers/create", {
      Image: "alpine",
      Labels: { privileged: "x", A: "1", a: "2" },
      HostConfig: { memoryswap: -1, cpuquota: 1, PortBindings: { "80/tcp": [{ hostport: "8080" }] } },
    });
    const body = plan.body as { Labels: Record<string, string>; HostConfig: Record<string, unknown> };
    expect(body.Labels).toMatchObject({ privileged: "x", A: "1", a: "2" });
    expect(Object.keys(body.HostConfig).filter((key) => /swap|quota/i.test(key))).toEqual([]);
    expect(JSON.parse(body.Labels["sand.publish"]!)).toEqual([{ container: "80/tcp", host: "8080" }]);
  });
});

describe("docker broker policy: exec (H2)", () => {
  test("a privileged exec is refused, in any case", () => {
    for (const body of [{ Cmd: ["sh"], Privileged: true }, { Cmd: ["sh"], privileged: true }]) {
      const error = refusal(() => planRequest(scope, "POST", "/v1.47/containers/web/exec", body));
      expect(error.status).toBe(403);
      expect(error.message).toContain("privileged exec");
    }
  });

  test("a normal exec (root too, as a new container may run as root) goes on with its checked body", () => {
    const body = { AttachStdout: true, Cmd: ["id"], User: "root", Privileged: false };
    const plan = planRequest(scope, "POST", "/v1.47/containers/web/exec", body);
    expect(plan.target).toBe("/v1.47/containers/sand-s1-web/exec");
    expect(plan.owned).toEqual([{ kind: "container", ref: "sand-s1-web" }]);
    expect(plan.body).toEqual(body);
    expect(plan.json).toBe(true);
    expect(planRequest(scope, "POST", "/exec/abc/start", {}).owned).toEqual([{ kind: "exec", ref: "abc" }]);
  });
});

describe("docker broker policy: update (L1)", () => {
  const update = (body: Record<string, unknown>) => planRequest(scope, "POST", "/containers/web/update", body).body!;

  test("the limits of the sandbox apply, as at the create", () => {
    expect(update({ Memory: 64 * 2 ** 30, NanoCpus: 64e9, PidsLimit: 1e6, MemorySwap: -1 })).toEqual({
      Memory: scope.memoryBytes,
      NanoCpus: scope.nanoCpus,
      PidsLimit: scope.pidsLimit,
      MemorySwap: 2 * scope.memoryBytes,
    });
    expect(update({ PidsLimit: 0 }).PidsLimit).toBe(scope.pidsLimit);
    expect(update({ PidsLimit: -1 }).PidsLimit).toBe(scope.pidsLimit);
    expect(update({ memory: 64 * 2 ** 30 }).Memory).toBe(scope.memoryBytes);
    expect(update({ CpuQuota: 10_000_000, CpuPeriod: 100_000, CpuRealtimeRuntime: 1 })).toEqual({});
  });

  test("an update within the limits goes on as it is", () => {
    const body = { Memory: 512 * 2 ** 20, NanoCpus: 1e9, PidsLimit: 100, CpuShares: 512, RestartPolicy: { Name: "always" } };
    const plan = planRequest(scope, "POST", "/containers/web/update", body);
    expect(plan.body).toEqual(body);
    expect(plan.owned).toEqual([{ kind: "container", ref: "sand-s1-web" }]);
    // 0 is "no change" for the memory and the CPUs.
    expect(update({ Memory: 0, NanoCpus: 0 })).toEqual({ Memory: 0, NanoCpus: 0 });
  });

  test("the refused fields of a new container are refused in an update", () => {
    for (const body of [{ Devices: [{ PathOnHost: "/dev/kvm" }] }, { CgroupParent: "/" }, { DeviceRequests: [{ Count: -1 }] }, { OomKillDisable: true }]) {
      expect(refusal(() => update(body)).status).toBe(403);
    }
  });
});

describe("docker broker policy: images (L2)", () => {
  test("a remove names the image to check; a prune gets the label filter of the sandbox", () => {
    expect(planRequest(scope, "DELETE", "/v1.47/images/alpine:3?force=1", undefined).owned).toEqual([{ kind: "image", ref: "alpine:3" }]);
    const nested = planRequest(scope, "DELETE", "/images/myorg/app:1", undefined);
    expect(nested.owned).toEqual([{ kind: "image", ref: "myorg/app:1" }]);
    expect(nested.target).toBe("/images/myorg/app:1");
    expect(nested.images?.use).toBe("remove");
    expect(planRequest(scope, "DELETE", "/images/myorg%2Fapp", undefined).owned).toEqual([{ kind: "image", ref: "myorg/app" }]);
    const prune = planRequest(scope, "POST", "/images/prune?filters=%7B%22dangling%22%3A%5B%22true%22%5D%7D", undefined);
    expect(JSON.parse(new URL(prune.target, "http://x").searchParams.get("filters")!)).toEqual({ dangling: ["true"], label: { "sand.broker=s1": true } });
    // A list and an inspect: no owner check; an inspect reads the name of the sandbox first.
    expect(planRequest(scope, "GET", "/images/json", undefined).owned).toEqual([]);
    const inspect = planRequest(scope, "GET", "/images/myorg/app:1/json", undefined);
    expect(inspect.target).toBe("/images/myorg/app:1/json");
    expect(inspect.images).toMatchObject({ names: ["myorg/app:1"], use: "read" });
    inspect.images!.apply(["sand.invalid/s1/myorg/app:1"]);
    expect(inspect.target).toBe("/images/sand.invalid/s1/myorg/app:1/json");
  });

  test("a built image gets the labels of the sandbox; a sand. label of the agent goes", () => {
    const labels = encodeURIComponent(JSON.stringify({ [LABEL_BROKER]: "other", keep: "1" }));
    const plan = planRequest(scope, "POST", `/build?t=x&labels=${labels}`, undefined);
    expect(JSON.parse(new URL(plan.target, "http://x").searchParams.get("labels")!)).toEqual({ keep: "1", [LABEL_SANDBOX]: "s1", [LABEL_BROKER]: "s1" });
  });
});

describe("docker broker policy: image names of the sandbox (shared engine)", () => {
  const query = (plan: { target: string }) => new URL(plan.target, "http://x").searchParams;

  test("the reference grammar of the engine", () => {
    expect(parseImageName("alpine")).toEqual({ domain: "docker.io", path: "library/alpine" });
    expect(parseImageName("user/app:1")).toEqual({ domain: "docker.io", path: "user/app", tag: "1" });
    expect(parseImageName("ghcr.io/org/app:1")).toEqual({ domain: "ghcr.io", path: "org/app", tag: "1" });
    expect(parseImageName("localhost:5000/app")).toEqual({ domain: "localhost:5000", path: "app" });
    expect(parseImageName("index.docker.io/library/alpine:3")).toEqual({ domain: "docker.io", path: "library/alpine", tag: "3" });
    expect(parseImageName(`alpine@sha256:${"a".repeat(64)}`)).toEqual({ domain: "docker.io", path: "library/alpine", digest: `sha256:${"a".repeat(64)}` });
    for (const bad of ["", "UPPER", "a//b", "app:", "a:b:c", "-x", `sha256:${"a".repeat(64)}`, "a".repeat(64), `x/${"a".repeat(260)}`]) {
      expect(parseImageName(bad)).toBeNull();
    }
    expect(familiarName(parseImageName("docker.io/library/alpine")!)).toBe("alpine");
    expect(familiarName(parseImageName("ghcr.io/org/app")!)).toBe("ghcr.io/org/app");
  });

  test("the namespace of a sandbox, and the names that the sandbox sees", () => {
    expect(sandboxImage("s1", parseImageName("myapp")!)).toBe("sand.invalid/s1/myapp:latest");
    expect(sandboxImage("s1", parseImageName("user/app:2")!)).toBe("sand.invalid/s1/user/app:2");
    expect(sandboxImage("s1", parseImageName("ghcr.io/org/app:1")!)).toBe("sand.invalid/s1/ghcr.io/org/app:1");
    expect(sandboxImage("s1", parseImageName("localhost:5000/app:1")!)).toBe("sand.invalid/s1/localhost__5000/app:1");
    expect(sandboxImage("s1", parseImageName("Registry.Example.com/app")!)).toBe("sand.invalid/s1/registry.example.com/app:latest");
    expect(sandboxImage("s1", parseImageName(`x/${"a".repeat(240)}`)!)).toBeNull();
    // A sandbox ID that is not a path component (upper case): hex.
    expect(namespaceOf("Sbx-1")).toBe(`sand.invalid/x${Buffer.from("Sbx-1").toString("hex")}/`);
    for (const name of ["myapp:latest", "user/app:2", "ghcr.io/org/app:1", "localhost:5000/app:1"]) {
      expect(visibleImage("s1", sandboxImage("s1", parseImageName(name)!)!)).toBe(name);
    }
    expect(visibleImage("s1", "alpine:3")).toBe("alpine:3");
    expect(visibleImage("s1", "sand.invalid/s2/myapp:latest")).toBeNull();
    // "s1" is not a prefix of "s10".
    expect(visibleImage("s1", "sand.invalid/s10/myapp:latest")).toBeNull();
    expect(visibleImages("s1", ["sand.invalid/s1/a:1", "sand.invalid/s2/b:1", "c:1"])).toEqual(["a:1", "c:1"]);
    expect(visibleImages("s1", null)).toBeNull();
  });

  test("a build writes its tags in the namespace (each tag, :latest by default)", () => {
    const plan = planRequest(scope, "POST", "/v1.47/build?t=myapp&t=ghcr.io%2Forg%2Fapp%3A1&t=localhost%3A5000%2Fx%3A2", undefined);
    expect(query(plan).getAll("t")).toEqual(["sand.invalid/s1/myapp:latest", "sand.invalid/s1/ghcr.io/org/app:1", "sand.invalid/s1/localhost__5000/x:2"]);
    // No tag: no name, as the engine does.
    expect(query(planRequest(scope, "POST", "/build", undefined)).getAll("t")).toEqual([]);
  });

  test("a build tag in the reserved domain, with a digest or not a name is refused", () => {
    for (const tag of ["sand.invalid/s2/myapp:1", "SAND.invalid/s2/x", `x@sha256:${"a".repeat(64)}`, "UPPER", "a:b:c"]) {
      expect(refusal(() => planRequest(scope, "POST", `/build?t=${encodeURIComponent(tag)}`, undefined)).status).toBe(400);
    }
  });

  test("a tag, a commit and an import write in the namespace; the source of a tag is read", () => {
    const tag = planRequest(scope, "POST", "/images/alpine:3/tag?repo=myapp&tag=1", undefined);
    expect(query(tag).get("repo")).toBe("sand.invalid/s1/myapp");
    expect(query(tag).get("tag")).toBe("1");
    expect(tag.images).toMatchObject({ names: ["alpine:3"], use: "read" });
    tag.images!.apply(["sand.invalid/s1/alpine:3"]);
    expect(tag.target).toBe("/images/sand.invalid/s1/alpine:3/tag?repo=sand.invalid%2Fs1%2Fmyapp&tag=1");
    // `docker tag x ghcr.io/org/app` (no tag): latest.
    const remote = planRequest(scope, "POST", "/images/x/tag?repo=ghcr.io%2Forg%2Fapp", undefined);
    expect([query(remote).get("repo"), query(remote).get("tag")]).toEqual(["sand.invalid/s1/ghcr.io/org/app", "latest"]);
    const commit = planRequest(scope, "POST", "/commit?container=web&repo=snap&tag=2", undefined);
    expect([query(commit).get("container"), query(commit).get("repo"), query(commit).get("tag")]).toEqual(["sand-s1-web", "sand.invalid/s1/snap", "2"]);
    expect(commit.owned).toEqual([{ kind: "container", ref: "sand-s1-web" }]);
    const imported = planRequest(scope, "POST", "/images/create?fromSrc=-&repo=imp&tag=1", undefined);
    expect([query(imported).get("repo"), query(imported).get("tag")]).toEqual(["sand.invalid/s1/imp", "1"]);
  });

  test("a write or a read of the reserved domain is refused; a commit with no container is refused", () => {
    for (const [method, target] of [
      ["POST", "/images/alpine/tag?repo=sand.invalid%2Fs2%2Fx"],
      ["POST", "/commit?container=web&repo=sand.invalid%2Fs2%2Fx"],
      ["POST", "/images/create?fromSrc=-&repo=sand.invalid%2Fs2%2Fx"],
      ["POST", "/images/create?fromImage=sand.invalid%2Fs2%2Fx&tag=1"],
      ["GET", "/images/sand.invalid/s2/x:1/json"],
      ["POST", "/images/sand.invalid/s2/x:1/push"],
      ["DELETE", "/images/sand.invalid/s2/x:1"],
      ["GET", "/images/get?names=sand.invalid%2Fs2%2Fx"],
      ["POST", "/commit?repo=x"],
    ] as const) {
      expect(refusal(() => planRequest(scope, method, target, undefined)).status).toBe(400);
    }
    expect(refusal(() => planRequest(scope, "POST", "/containers/create", { Image: "sand.invalid/s2/x:1" })).status).toBe(400);
  });

  test("docker load is refused: an archive names its own images", () => {
    for (const target of ["/images/load", "/v1.47/images/load?quiet=1"]) {
      const error = refusal(() => planRequest(scope, "POST", target, undefined));
      expect(error.status).toBe(403);
      expect(error.message).toContain("docker load");
    }
  });

  test("a pull, a push, a save, a history and a search: the shared name, or the name of the sandbox first", () => {
    const pull = planRequest(scope, "POST", "/images/create?fromImage=alpine&tag=3", undefined);
    expect(pull.target).toBe("/images/create?fromImage=alpine&tag=3");
    expect(pull.images).toBeUndefined();
    expect(planRequest(scope, "POST", "/images/ghcr.io/org/app/push?tag=1", undefined).images).toMatchObject({ names: ["ghcr.io/org/app"], use: "push" });
    expect(planRequest(scope, "GET", "/images/app/history", undefined).images).toMatchObject({ names: ["app"], use: "read" });
    expect(planRequest(scope, "GET", "/images/app/get", undefined).images).toMatchObject({ names: ["app"], use: "read" });
    const save = planRequest(scope, "GET", "/images/get?names=a&names=b&names=c", undefined);
    expect(save.images).toMatchObject({ names: ["a", "b", "c"], use: "read" });
    save.images!.apply(["sand.invalid/s1/a:latest", "b", "c"]);
    expect(query(save).getAll("names")).toEqual(["sand.invalid/s1/a:latest", "b", "c"]);
    expect(planRequest(scope, "GET", "/images/search?term=x", undefined).target).toBe("/images/search?term=x");
    expect(refusal(() => planRequest(scope, "POST", "/images/app/other", undefined)).status).toBe(404);
  });

  test("a new container reads its image as a run", () => {
    const plan = planRequest(scope, "POST", "/containers/create", { Image: "myapp" });
    expect(plan.images).toMatchObject({ names: ["myapp"], use: "run" });
    plan.images!.apply(["sand.invalid/s1/myapp:latest"]);
    expect(plan.container!.body.Image).toBe("sand.invalid/s1/myapp:latest");
  });

  test("a remove of a name of the namespace needs no label check; a shared name does", () => {
    const own = planRequest(scope, "DELETE", "/images/myapp", undefined);
    own.images!.apply(["sand.invalid/s1/myapp:latest"]);
    expect(own.owned).toEqual([]);
    expect(own.target).toBe("/images/sand.invalid/s1/myapp:latest");
    const shared = planRequest(scope, "DELETE", "/images/myapp", undefined);
    shared.images!.apply(["myapp"]);
    expect(shared.owned).toEqual([{ kind: "image", ref: "myapp" }]);
  });

  test("the reference filter of a list also matches the names of the sandbox", () => {
    const filters = (target: string) => JSON.parse(query(planRequest(scope, "GET", target, undefined)).get("filters")!);
    expect(filters(`/images/json?filters=${encodeURIComponent(JSON.stringify({ reference: ["myapp:1"] }))}`)).toEqual({ reference: ["myapp:1", "sand.invalid/s1/myapp:1"] });
    expect(filters(`/images/json?filters=${encodeURIComponent(JSON.stringify({ reference: { "ghcr.io/org/app": true } }))}`)).toEqual({
      reference: { "ghcr.io/org/app": true, "sand.invalid/s1/ghcr.io/org/app": true },
    });
    expect(filters(`/images/json?filters=${encodeURIComponent(JSON.stringify({ dangling: ["true"] }))}`)).toEqual({ dangling: ["true"] });
  });

  test("the answers show the names of the sandbox, not those of other sandboxes", () => {
    expect(rewriteAnswer(scope, "image", { Id: "i", RepoTags: ["sand.invalid/s1/myapp:latest", "sand.invalid/s2/x:1", "alpine:3"], RepoDigests: [] })).toEqual({
      Id: "i",
      RepoTags: ["myapp:latest", "alpine:3"],
      RepoDigests: [],
    });
    expect(
      rewriteAnswer(scope, "images", [
        { Id: "a", RepoTags: ["sand.invalid/s1/myapp:latest"] },
        { Id: "b", RepoTags: ["sand.invalid/s2/theirs:1"] },
        { Id: "c", RepoTags: [] },
        { Id: "d", RepoTags: null },
      ]),
    ).toEqual([
      { Id: "a", RepoTags: ["myapp:latest"] },
      { Id: "c", RepoTags: [] },
      { Id: "d", RepoTags: null },
    ]);
    expect(rewriteAnswer(scope, "removed", [{ Untagged: "sand.invalid/s1/myapp:latest" }, { Deleted: "sha256:x" }])).toEqual([
      { Untagged: "myapp:latest" },
      { Deleted: "sha256:x" },
    ]);
    const container = rewriteAnswer(scope, "container", { Name: "/sand-s1-web", Image: "sha256:x", Config: { Image: "sand.invalid/s1/myapp:latest" } }) as Record<string, unknown>;
    expect((container.Config as Record<string, unknown>).Image).toBe("myapp:latest");
    const listed = rewriteAnswer(scope, "containers", [{ Names: ["/sand-s1-web"], Image: "sand.invalid/s1/myapp:latest" }]) as Record<string, unknown>[];
    expect(listed[0]!.Image).toBe("myapp:latest");
  });
});

describe("docker broker policy: BuildKit and build entitlements", () => {
  test("BuildKit is refused in every sandbox, open or closed (/grpc, /session, version=2)", () => {
    for (const target of ["/grpc", "/session", "/v1.47/grpc", "/v1.47/session", "/build?version=2", "/v1.47/build?t=x&version=2"]) {
      for (const sandbox of [scope, { ...scope, closed: true }]) {
        const error = refusal(() => planRequest(sandbox, "POST", target, undefined));
        expect(error.status).toBe(403);
        expect(error.message).toContain("DOCKER_BUILDKIT=0");
      }
    }
  });

  test("the entitlements, a cgroup parent and the host network of a build are refused", () => {
    for (const target of [
      "/build?allow=network.host",
      "/build?allow=security.insecure",
      "/build?allow=network.host%2Csecurity.insecure",
      "/build?allow=device",
      "/build?cgroupparent=%2F",
      "/build?networkmode=host",
      "/build?networkmode=HOST",
    ]) {
      expect(refusal(() => planRequest(scope, "POST", target, undefined)).status).toBe(403);
    }
  });

  test("a classic build still works: tags, build args, a network of the sandbox, no network", () => {
    const plan = planRequest(scope, "POST", "/v1.47/build?t=app&buildargs=%7B%22A%22%3A%221%22%7D&version=1&allow=", undefined);
    const query = new URL(plan.target, "http://x").searchParams;
    expect(new URL(plan.target, "http://x").pathname).toBe("/v1.47/build");
    expect(query.get("networkmode")).toBe("sand-box-g1");
    expect(query.get("t")).toBe("sand.invalid/s1/app:latest");
    expect(JSON.parse(query.get("buildargs")!)).toEqual({ A: "1" });
  });

  test("the build cache prune is refused: the cache has no sandbox labels", () => {
    for (const target of ["/build/prune", "/v1.47/build/prune?all=1", "/build/prune?filters=%7B%22label%22%3A%5B%22sand.broker%3Ds1%22%5D%7D"]) {
      const error = refusal(() => planRequest(scope, "POST", target, undefined));
      expect(error.status).toBe(403);
      expect(error.message).toContain("builder prune");
    }
  });
});

describe("docker broker policy: network create", () => {
  const create = (spec: Record<string, unknown>) => planRequest(scope, "POST", "/networks/create", { Name: "n", ...spec });

  test("a host option, another driver, a swarm field, a scope or an IPAM setting is refused", () => {
    for (const spec of [
      { Options: { "com.docker.network.bridge.name": "docker0" } },
      { Options: { "com.docker.network.bridge.host_binding_ipv4": "0.0.0.0" } },
      { Options: { "com.docker.network.bridge.enable_ip_masquerade": "false" } },
      { Options: { "com.docker.network.bridge.gateway_mode_ipv4": "routed" } },
      { Options: { "com.docker.network.bridge.trusted_host_interfaces": "eth0" } },
      { Options: { "com.docker.network.bridge.inhibit_ipv4": "true" } },
      { Options: { "parent": "eth0" } },
      { options: { "com.docker.network.bridge.name": "docker0" } },
      { Driver: "macvlan" },
      { Driver: "ipvlan" },
      { Driver: "host" },
      { Driver: "overlay" },
      { Driver: "null" },
      { driver: "macvlan" },
      { ConfigFrom: { Network: "x" } },
      { ConfigOnly: true },
      { Ingress: true },
      { Attachable: true },
      { Scope: "swarm" },
      { Scope: "global" },
      { IPAM: { Driver: "some-plugin" } },
      { IPAM: { Options: { x: "1" } } },
      { IPAM: { Config: [{ Subnet: "10.0.0.0/8" }] } },
      { ipam: { config: [{ subnet: "192.168.1.0/24", gateway: "192.168.1.1" }] } },
      { IPAM: { Config: [{ AuxiliaryAddresses: { host: "10.0.0.1" } }] } },
    ]) {
      expect(refusal(() => create(spec)).status).toBe(403);
    }
    expect(refusal(() => create({ Options: "x" })).status).toBe(400);
    expect(refusal(() => create({ IPAM: "x" })).status).toBe(400);
  });

  test("a network is internal: Internal false of the agent does not win", () => {
    for (const spec of [{ Internal: false }, { internal: false }, {}]) {
      const body = create(spec).body!;
      expect(body.Internal).toBe(true);
      expect(Object.keys(body).filter((key) => key.toLowerCase() === "internal")).toEqual(["Internal"]);
    }
  });

  test("the normal forms still work: Compose, the CLI, Testcontainers, the safe options", () => {
    const plan = create({
      Driver: "bridge",
      Scope: "local",
      CheckDuplicate: true,
      EnableIPv6: false,
      IPAM: { Driver: "default", Options: {}, Config: [] },
      Options: { "com.docker.network.driver.mtu": "1400", "com.docker.network.bridge.enable_icc": "true", "com.docker.network.container_iface_prefix": "eth" },
      Labels: { "com.docker.compose.network": "default" },
    });
    expect(plan.body).toMatchObject({ Name: "sand-s1-n", Driver: "bridge", Internal: true, Labels: { "com.docker.compose.network": "default", [LABEL_BROKER]: "s1" } });
    for (const spec of [{ Driver: "" }, { IPAM: null }, { IPAM: { Driver: "", Config: null } }, { Options: null }, { Scope: "" }]) {
      expect(create(spec).body!.Internal).toBe(true);
    }
  });
});

describe("docker broker policy: existing volumes", () => {
  test("a volume with a driver that is not local, or with driver options, is refused", () => {
    for (const found of [
      { Driver: "local", Options: { type: "none", o: "bind", device: "/" } },
      { Driver: "local", Options: { type: "nfs", o: "addr=10.0.0.1", device: ":/x" } },
      { Driver: "some-plugin", Options: null },
      { Driver: "some-plugin", Options: {} },
    ]) {
      const error = refusal(() => checkExistingVolume(scope, "sand-s1-data", found));
      expect(error.status).toBe(403);
      expect(error.message).toContain("data");
    }
  });

  test("a plain local volume is mounted", () => {
    for (const found of [{ Driver: "local", Options: null }, { Driver: "local", Options: {} }, { Driver: "local" }]) {
      expect(() => checkExistingVolume(scope, "sand-s1-data", found)).not.toThrow();
    }
  });
});

describe("docker broker policy: encoded paths", () => {
  test("the policy reads the path as the engine decodes it", () => {
    expect(refusal(() => planRequest(scope, "POST", "/containers%2Fcreate", { HostConfig: { Privileged: true } })).status).toBe(400);
    expect(refusal(() => planRequest(scope, "POST", "/v1.47/containers%2Fcreate", {})).status).toBe(400);
    expect(refusal(() => planRequest(scope, "POST", "/%73warm/init", undefined)).status).toBe(403);
    expect(refusal(() => planRequest(scope, "POST", "/%761.47/swarm/init", undefined)).status).toBe(403);
    expect(refusal(() => planRequest(scope, "POST", "/v1.47%2Fswarm/init", undefined)).status).toBe(400);
    expect(refusal(() => planRequest(scope, "POST", "/%63ontainers/create", { HostConfig: { Privileged: true } })).status).toBe(403);
    expect(refusal(() => planRequest(scope, "POST", "/exec/abc%2Fx/start", undefined)).status).toBe(400);
    expect(refusal(() => planRequest(scope, "GET", "/images/a%2F..%2F..%2Fswarm/json", undefined)).status).toBe(400);
    expect(refusal(() => planRequest(scope, "GET", "/containers/%E0%A4%A/json", undefined)).status).toBe(400);
    const create = planRequest(scope, "POST", "/%63ontainers/create", { Image: "alpine" });
    expect(create.container).toBeDefined();
    expect(create.target).toBe("/containers/create");
  });
});

// == The request handler with a fake engine

interface Seen {
  method: string;
  path: string;
  search: string;
  body: string;
}

describe("docker broker policy: the request handler", () => {
  const seen: Seen[] = [];
  /** The images of the fake engine: name -> labels. */
  const images: Record<string, Record<string, string> | null> = {
    "mine:1": { [LABEL_BROKER]: "s1" },
    "alpine:3": null,
    "other/app": { [LABEL_BROKER]: "s2" },
    "sand.invalid/s1/myapp:latest": { [LABEL_BROKER]: "s1" },
    "sand.invalid/s2/theirs:1": { [LABEL_BROKER]: "s2" },
    "theirs:1": null,
  };
  /** The volumes of the fake engine. */
  const volumes: Record<string, { Driver: string; Options: Record<string, string> | null; Labels: Record<string, string> }> = {
    "sand-s1-plain": { Driver: "local", Options: null, Labels: { [LABEL_BROKER]: "s1" } },
    "sand-s1-hostbind": { Driver: "local", Options: { type: "none", o: "bind", device: "/" }, Labels: { [LABEL_BROKER]: "s1" } },
    "sand-s1-plugin": { Driver: "some-plugin", Options: {}, Labels: { [LABEL_BROKER]: "s1" } },
  };
  let engine: ReturnType<typeof Bun.serve>;
  let broker: { close: () => void };
  let port = 0;

  beforeAll(async () => {
    engine = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        const path = decodeURIComponent(url.pathname.replace(/^\/v[\d.]+\//, "/"));
        const body = await request.text();
        const parts = path.split("/");
        if (request.method === "GET" && parts[1] === "containers" && parts[3] === "json") {
          if (parts[2] !== "sand-s1-web") return Response.json({ message: "no such container" }, { status: 404 });
          return Response.json({ Id: "c1", Name: "/sand-s1-web", Config: { Labels: { [LABEL_BROKER]: "s1" } } });
        }
        if (request.method === "GET" && path === "/containers/json") return Response.json([]);
        if (request.method === "GET" && parts[1] === "images" && path.endsWith("/json") && path !== "/images/json") {
          const name = parts.slice(2, -1).join("/");
          if (!(name in images)) return Response.json({ message: "no such image" }, { status: 404 });
          return Response.json({ Id: `sha256:${name}`, RepoTags: [name], Config: { Labels: images[name] } });
        }
        if (request.method === "GET" && parts[1] === "volumes" && parts[2]) {
          const volume = volumes[parts[2]];
          if (!volume) return Response.json({ message: "no such volume" }, { status: 404 });
          return Response.json({ Name: parts[2], ...volume });
        }
        seen.push({ method: request.method, path, search: url.search, body });
        if (path.endsWith("/exec")) return Response.json({ Id: "e1" }, { status: 201 });
        if (request.method === "DELETE") return Response.json([{ Untagged: parts.slice(2).join("/") }]);
        if (path === "/images/json") {
          return Response.json([
            { Id: "a", RepoTags: ["sand.invalid/s1/myapp:latest"] },
            { Id: "b", RepoTags: ["sand.invalid/s2/theirs:1"] },
            { Id: "c", RepoTags: ["alpine:3"] },
          ]);
        }
        if (path === "/containers/create") return Response.json({ Id: "c2", Warnings: [] }, { status: 201 });
        return Response.json({ Warnings: [] });
      },
    });
    broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
    port = (await (broker as ReturnType<typeof startBroker>).ready).port!;
  });

  afterAll(() => {
    broker.close();
    engine.stop(true);
  });

  /** One raw HTTP request to the broker: the status and the body of the answer. */
  function send(method: string, path: string, headers: string[], body = ""): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port }, () => {
        socket.write(`${method} ${path} HTTP/1.1\r\nHost: docker\r\n${[...headers, `Content-Length: ${Buffer.byteLength(body)}`, "Connection: close"].join("\r\n")}\r\n\r\n${body}`);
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
  const json = ["Content-Type: application/json"];
  const take = () => seen.splice(0, seen.length);

  test("a privileged exec does not reach the engine; a normal exec does, with its body", async () => {
    take();
    const refused = await send("POST", "/v1.47/containers/web/exec", json, JSON.stringify({ Cmd: ["sh"], privileged: true }));
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).message).toContain("privileged exec");
    expect(take()).toEqual([]);
    const ok = await send("POST", "/v1.47/containers/web/exec", json, JSON.stringify({ Cmd: ["id"], AttachStdout: true }));
    expect(ok.status).toBe(201);
    expect(JSON.parse(ok.body)).toEqual({ Id: "e1" });
    const [exec] = take();
    expect(exec!.path).toBe("/containers/sand-s1-web/exec");
    expect(JSON.parse(exec!.body)).toEqual({ Cmd: ["id"], AttachStdout: true });
  });

  test("an exec or an update whose body is not JSON (no Content-Type) does not reach the engine", async () => {
    take();
    for (const path of ["/containers/web/exec", "/containers/web/update", "/containers/create", "/volumes/create", "/networks/n1/connect"]) {
      const answer = await send("POST", path, [], JSON.stringify({ Cmd: ["sh"], Privileged: true, Memory: 2 ** 40 }));
      expect(answer.status).toBe(415);
    }
    expect(take()).toEqual([]);
  });

  test("an update reaches the engine with the limits of the sandbox", async () => {
    take();
    const answer = await send("POST", "/containers/web/update", json, JSON.stringify({ Memory: 2 ** 40, PidsLimit: 100 }));
    expect(answer.status).toBe(200);
    const [update] = take();
    expect(update!.path).toBe("/containers/sand-s1-web/update");
    expect(JSON.parse(update!.body)).toEqual({ Memory: scope.memoryBytes, PidsLimit: 100 });
  });

  test("a volume with driver options does not reach the engine", async () => {
    take();
    const answer = await send("POST", "/volumes/create", json, JSON.stringify({ Name: "x", DriverOpts: { type: "none" } }));
    expect(answer.status).toBe(403);
    expect(take()).toEqual([]);
  });

  test("only an image of the sandbox is removed; another image is refused, a missing one is 404", async () => {
    take();
    expect((await send("DELETE", "/v1.47/images/mine:1?force=1", [])).status).toBe(200);
    expect(take().map((entry) => [entry.method, entry.path, entry.search])).toEqual([["DELETE", "/images/mine:1", "?force=1"]]);
    for (const name of ["alpine:3", "other/app"]) {
      const answer = await send("DELETE", `/images/${name}`, []);
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.body).message).toContain("not of this sandbox");
    }
    expect((await send("DELETE", "/images/missing", [])).status).toBe(404);
    expect(take()).toEqual([]);
    expect((await send("POST", "/images/prune", [])).status).toBe(200);
    const [prune] = take();
    expect(JSON.parse(new URLSearchParams(prune!.search).get("filters")!)).toEqual({ label: { "sand.broker=s1": true } });
  });

  test("the refused builds, network creates, prunes and loads do not reach the engine", async () => {
    take();
    for (const [method, path, body] of [
      ["POST", "/build?version=2&t=x", ""],
      ["POST", "/grpc", ""],
      ["POST", "/session", ""],
      ["POST", "/build?allow=network.host", ""],
      ["POST", "/build?cgroupparent=%2F", ""],
      ["POST", "/build/prune?all=1", ""],
      ["POST", "/images/load", ""],
      ["POST", "/networks/create", JSON.stringify({ Name: "n", Options: { "com.docker.network.bridge.name": "docker0" } })],
      ["POST", "/networks/create", JSON.stringify({ Name: "n", Driver: "macvlan" })],
      ["POST", "/networks/create", JSON.stringify({ Name: "n", IPAM: { Config: [{ Subnet: "10.0.0.0/8" }] } })],
      ["POST", "/networks/create", JSON.stringify({ Name: "n", ConfigFrom: { Network: "x" } })],
      ["POST", "/build?t=sand.invalid%2Fs2%2Fx", ""],
      ["POST", "/images/alpine:3/tag?repo=sand.invalid%2Fs2%2Fx", ""],
    ] as const) {
      const answer = await send(method, path, body ? json : [], body);
      expect([path, answer.status]).toEqual([path, path.includes("sand.invalid") ? 400 : 403]);
    }
    expect(take()).toEqual([]);
  });

  test("a network create reaches the engine internal, with the safe options", async () => {
    take();
    const spec = { Name: "n", Internal: false, Options: { "com.docker.network.driver.mtu": "1400" } };
    expect((await send("POST", "/networks/create", json, JSON.stringify(spec))).status).toBe(200);
    const [create] = take();
    expect(JSON.parse(create!.body)).toMatchObject({ Name: "sand-s1-n", Internal: true, Options: { "com.docker.network.driver.mtu": "1400" } });
  });

  test("a build and a tag reach the engine with the names of the sandbox", async () => {
    take();
    expect((await send("POST", "/build?t=myapp%3A2", [], "")).status).toBe(200);
    expect((await send("POST", "/images/alpine:3/tag?repo=myapp&tag=3", [], "")).status).toBe(200);
    // The source of a tag: the name of the sandbox first.
    expect((await send("POST", "/images/myapp/tag?repo=copy", [], "")).status).toBe(200);
    const [build, tag, own] = take();
    expect(new URLSearchParams(build!.search).get("t")).toBe("sand.invalid/s1/myapp:2");
    expect([tag!.path, new URLSearchParams(tag!.search).get("repo"), new URLSearchParams(tag!.search).get("tag")]).toEqual(["/images/alpine:3/tag", "sand.invalid/s1/myapp", "3"]);
    expect([own!.path, new URLSearchParams(own!.search).get("repo")]).toEqual(["/images/sand.invalid/s1/myapp:latest/tag", "sand.invalid/s1/copy"]);
  });

  test("a new container runs the image of the sandbox first, a shared image, and not an image of another sandbox", async () => {
    take();
    const run = async (image: string) => send("POST", "/containers/create", json, JSON.stringify({ Image: image }));
    expect((await run("myapp")).status).toBe(201);
    expect((await run("alpine:3")).status).toBe(201);
    // theirs:1 is a shared name that another sandbox does not own (a pull): it runs.
    expect((await run("theirs:1")).status).toBe(201);
    expect(take().map((entry) => JSON.parse(entry.body).Image)).toEqual(["sand.invalid/s1/myapp:latest", "alpine:3", "theirs:1"]);
    // A shared name with the label of another sandbox (an older broker wrote it): refused.
    const refused = await run("other/app");
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.body).message).toContain("another sandbox");
    expect(take()).toEqual([]);
  });

  test("a push of an image of the sandbox does not reach the engine; a push of a pulled image does", async () => {
    take();
    const refused = await send("POST", "/images/myapp/push?tag=latest", []);
    expect(refused.status).toBe(403);
    expect(take()).toEqual([]);
    expect((await send("POST", "/images/alpine/push?tag=3", [])).status).toBe(200);
    expect(take().map((entry) => entry.path)).toEqual(["/images/alpine/push"]);
  });

  test("a remove of an image of the sandbox reaches the engine by its engine name; the answer has the name of the sandbox", async () => {
    take();
    const answer = await send("DELETE", "/images/myapp", []);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual([{ Untagged: "myapp:latest" }]);
    expect(take().map((entry) => [entry.method, entry.path])).toEqual([["DELETE", "/images/sand.invalid/s1/myapp:latest"]]);
  });

  test("a list and an inspect show the names of the sandbox only", async () => {
    take();
    const list = await send("GET", "/images/json", []);
    expect(JSON.parse(list.body).map((image: { RepoTags: string[] }) => image.RepoTags)).toEqual([["myapp:latest"], ["alpine:3"]]);
    const inspect = await send("GET", "/images/myapp/json", []);
    expect(JSON.parse(inspect.body).RepoTags).toEqual(["myapp:latest"]);
  });

  test("a mount of an existing volume with driver options does not reach the engine; a plain one does", async () => {
    take();
    for (const name of ["hostbind", "plugin"]) {
      for (const hostConfig of [{ Binds: [`${name}:/data`] }, { Mounts: [{ Type: "volume", Source: name, Target: "/data" }] }]) {
        const answer = await send("POST", "/containers/create", json, JSON.stringify({ Image: "alpine:3", HostConfig: hostConfig }));
        expect(answer.status).toBe(403);
        expect(JSON.parse(answer.body).message).toContain("driver options");
      }
    }
    expect(take()).toEqual([]);
    expect((await send("POST", "/containers/create", json, JSON.stringify({ Image: "alpine:3", HostConfig: { Binds: ["plain:/data"] } }))).status).toBe(201);
    const [create] = take();
    expect(JSON.parse(create!.body).HostConfig.Binds).toEqual(["sand-s1-plain:/data"]);
  });

  test("an encoded path does not reach the engine", async () => {
    take();
    expect((await send("POST", "/containers%2Fcreate", json, JSON.stringify({ Image: "alpine", HostConfig: { Privileged: true } }))).status).toBe(400);
    expect((await send("POST", "/%73warm/init", json, "{}")).status).toBe(403);
    expect(take()).toEqual([]);
  });
});
