// The policy of the Docker broker for volumes with a driver, exec, update, images, the case of field names and
// encoded paths (the security fixes of 2026-12-09). Unit tests of planRequest, and a fake engine for the checks that
// the request handler makes (the body type and the owner of an image). No real engine, no timers.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { type BrokerScope, LABEL_BROKER, LABEL_SANDBOX, Refusal, planRequest, startBroker } from "../src/docker-broker/broker.ts";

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
    expect(planRequest(scope, "DELETE", "/images/myorg%2Fapp", undefined).owned).toEqual([{ kind: "image", ref: "myorg/app" }]);
    const prune = planRequest(scope, "POST", "/images/prune?filters=%7B%22dangling%22%3A%5B%22true%22%5D%7D", undefined);
    expect(JSON.parse(new URL(prune.target, "http://x").searchParams.get("filters")!)).toEqual({ dangling: ["true"], label: { "sand.broker=s1": true } });
    // A list, an inspect and a pull stay as they are.
    expect(planRequest(scope, "GET", "/images/json", undefined).owned).toEqual([]);
    expect(planRequest(scope, "GET", "/images/myorg/app:1/json", undefined).target).toBe("/images/myorg/app:1/json");
  });

  test("a built image gets the labels of the sandbox; a sand. label of the agent goes", () => {
    const labels = encodeURIComponent(JSON.stringify({ [LABEL_BROKER]: "other", keep: "1" }));
    for (const target of [`/build?t=x&labels=${labels}`, `/build?t=x&version=2&labels=${labels}`]) {
      const plan = planRequest(scope, "POST", target, undefined);
      expect(JSON.parse(new URL(plan.target, "http://x").searchParams.get("labels")!)).toEqual({ keep: "1", [LABEL_SANDBOX]: "s1", [LABEL_BROKER]: "s1" });
    }
  });

  test("a closed sandbox refuses BuildKit through /grpc and /session too", () => {
    const closed = { ...scope, closed: true };
    for (const path of ["/grpc", "/session", "/v1.47/grpc"]) {
      expect(refusal(() => planRequest(closed, "POST", path, undefined)).message).toContain("BuildKit");
      expect(planRequest(scope, "POST", path, undefined).target).toBe(path);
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
        if (request.method === "GET" && parts[1] === "images" && path.endsWith("/json")) {
          const name = parts.slice(2, -1).join("/");
          const labels: Record<string, Record<string, string> | null> = { "mine:1": { [LABEL_BROKER]: "s1" }, "alpine:3": null, "other/app": { [LABEL_BROKER]: "s2" } };
          if (!(name in labels)) return Response.json({ message: "no such image" }, { status: 404 });
          return Response.json({ Id: `sha256:${name}`, Config: { Labels: labels[name] } });
        }
        seen.push({ method: request.method, path, search: url.search, body });
        if (path.endsWith("/exec")) return Response.json({ Id: "e1" }, { status: 201 });
        if (request.method === "DELETE") return Response.json([{ Untagged: parts.slice(2).join("/") }]);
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

  test("an encoded path does not reach the engine", async () => {
    take();
    expect((await send("POST", "/containers%2Fcreate", json, JSON.stringify({ Image: "alpine", HostConfig: { Privileged: true } }))).status).toBe(400);
    expect((await send("POST", "/%73warm/init", json, "{}")).status).toBe(403);
    expect(take()).toEqual([]);
  });
});
