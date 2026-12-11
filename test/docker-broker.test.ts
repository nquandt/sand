import { DEFAULT_BUILDER } from "../src/docker-broker/builder.ts";
import { listenPort } from "./forwarder-port.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrokerScope,
  LABEL_BROKER,
  LABEL_PORTS,
  LABEL_SANDBOX,
  Refusal,
  chunkedComplete,
  dechunk,
  engineAddress,
  engineName,
  headEnd,
  isAllowed,
  planContainer,
  planRequest,
  assignPorts,
  olderApi,
  portEntries,
  rewriteAnswer,
  sandboxName,
  scopeFromEnvironment,
  startBroker,
} from "../src/docker-broker/broker.ts";
import { brokerAddress, fetchPorts, Forwarder, routesOf, runForwarder, type Route } from "../src/docker-broker/forwarder.ts";
import { connect, createServer, type Server } from "node:net";

const scope: BrokerScope = {
  sandbox: "s1",
  network: "sand-box-g1",
  nanoCpus: 2e9,
  memoryBytes: 2048 * 1024 * 1024,
  pidsLimit: 2048,
  env: { https_proxy: "http://sand-proxy:3128" },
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

describe("docker broker: names", () => {
  test("the sandbox names get a prefix in the engine and lose it in the answers", () => {
    expect(engineName(scope, "workspace-db-1")).toBe("sand-s1-workspace-db-1");
    expect(engineName(scope, "/sand-s1-x")).toBe("sand-s1-x");
    expect(sandboxName(scope, "/sand-s1-workspace-db-1")).toBe("/workspace-db-1");
    expect(sandboxName(scope, "sand-box-g1")).toBe("bridge");
    expect(sandboxName(scope, "other")).toBe("other");
  });
});

describe("docker broker: a new container", () => {
  test("refuses the escapes from the sandbox", () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ Privileged: true }, "privileged"],
      [{ PidMode: "host" }, "PID"],
      [{ NetworkMode: "host" }, "host network"],
      [{ Binds: ["/:/host"] }, "bind mounts"],
      [{ Binds: ["C:\\Users:/x"] }, "bind mounts"],
      [{ Binds: ["./src:/app"] }, "bind mounts"],
      [{ Mounts: [{ Type: "bind", Source: "/etc", Target: "/x" }] }, "bind mounts"],
      [{ Devices: [{ PathOnHost: "/dev/kvm" }] }, "devices"],
      [{ DeviceRequests: [{ Count: -1 }] }, "GPUs"],
      [{ CapAdd: ["SYS_ADMIN"] }, "capabilities"],
      [{ SecurityOpt: ["seccomp=unconfined"] }, "unconfined"],
      [{ SecurityOpt: ["apparmor:unconfined"] }, "unconfined"],
      [{ MaskedPaths: [] }, "masked paths"],
      [{ Runtime: "sysbox-runc" }, "runtime"],
      [{ Sysctls: { "kernel.shmmax": "1" } }, "sysctls"],
      [{ CgroupnsMode: "host" }, "cgroup"],
    ];
    for (const [host, text] of cases) {
      const error = refusal(() => planContainer(scope, { Image: "alpine", HostConfig: host }));
      expect(error.status).toBe(403);
      expect(error.message).toContain(text);
      // A refusal of Sand, as the other refusals of the broker.
      expect(error.message).toStartWith("sand: ");
    }
  });

  test("labels, limits, the sandbox network and the proxy variables", () => {
    const plan = planContainer(scope, {
      Image: "postgres",
      Env: ["POSTGRES_PASSWORD=pw", "https_proxy=http://mine"],
      HostConfig: { NanoCpus: 8e9, Memory: 64 * 1024 * 1024, CpuQuota: 100000, Sysctls: { "net.ipv4.ip_forward": "1" } },
    });
    const body = plan.body as { Labels: Record<string, string>; Env: string[]; HostConfig: Record<string, unknown>; NetworkingConfig: { EndpointsConfig: Record<string, unknown> } };
    expect(body.Labels[LABEL_SANDBOX]).toBe("s1");
    expect(body.HostConfig.NanoCpus).toBe(2e9);
    expect(body.HostConfig.Memory).toBe(64 * 1024 * 1024);
    expect(body.HostConfig.PidsLimit).toBe(2048);
    expect(body.HostConfig.CpuQuota).toBeUndefined();
    expect(body.HostConfig.NetworkMode).toBe("sand-box-g1");
    expect(Object.keys(body.NetworkingConfig.EndpointsConfig)).toEqual(["sand-box-g1"]);
    // A variable of the container stays; the others come from the sandbox.
    expect(body.Env).toEqual(["POSTGRES_PASSWORD=pw", "https_proxy=http://mine"]);
  });

  test("a Compose container: its network and volume get the prefix, and it also joins the sandbox network", () => {
    const plan = planContainer(scope, {
      Image: "postgres",
      HostConfig: {
        NetworkMode: "workspace_default",
        Binds: ["workspace_dbdata:/var/lib/postgresql/data:rw"],
        Mounts: [{ Type: "volume", Source: "cache", Target: "/cache" }, { Type: "tmpfs", Target: "/tmp" }],
        PortBindings: { "5432/tcp": [{ HostIp: "", HostPort: "15432" }], "80/tcp": [{ HostPort: "" }] },
        VolumesFrom: ["helper:ro"],
      },
      NetworkingConfig: { EndpointsConfig: { workspace_default: { Aliases: ["db"] } } },
    });
    const body = plan.body as { Labels: Record<string, string>; HostConfig: Record<string, unknown>; NetworkingConfig: { EndpointsConfig: Record<string, unknown> } };
    expect(body.HostConfig.NetworkMode).toBe("sand-s1-workspace_default");
    expect(body.NetworkingConfig.EndpointsConfig).toEqual({ "sand-s1-workspace_default": { Aliases: ["db"] }, "sand-box-g1": {} });
    expect(body.HostConfig.Binds).toEqual(["sand-s1-workspace_dbdata:/var/lib/postgresql/data:rw"]);
    expect((body.HostConfig.Mounts as { Source?: string }[])[0]!.Source).toBe("sand-s1-cache");
    expect(body.HostConfig.VolumesFrom).toEqual(["sand-s1-helper:ro"]);
    expect(body.HostConfig.PortBindings).toEqual({});
    // A port with no host port gets one later (assignPorts).
    expect(JSON.parse(body.Labels[LABEL_PORTS]!)).toEqual([
      { container: "5432/tcp", host: "15432" },
      { container: "80/tcp", host: "" },
    ]);
    expect(plan.volumes).toEqual(["sand-s1-workspace_dbdata", "sand-s1-cache"]);
    expect(plan.networks).toEqual(["sand-s1-workspace_default"]);
    expect(plan.containers).toEqual(["sand-s1-helper"]);
  });

  test("the network of another container: no extra endpoint", () => {
    const plan = planContainer(scope, { Image: "x", HostConfig: { NetworkMode: "container:web" } });
    expect((plan.body.HostConfig as Record<string, unknown>).NetworkMode).toBe("container:sand-s1-web");
    expect(plan.body.NetworkingConfig).toBeUndefined();
    expect(plan.containers).toEqual(["sand-s1-web"]);
  });
});

describe("docker broker: requests", () => {
  test("a list gets the label filter of the sandbox (both filter forms)", () => {
    const list = planRequest(scope, "GET", "/v1.47/containers/json?all=1&filters=%7B%22label%22%3A%7B%22a%3Db%22%3Atrue%7D%7D", undefined);
    const filters = JSON.parse(new URL(list.target, "http://x").searchParams.get("filters")!);
    expect(filters.label).toEqual({ "a=b": true, "sand.broker=s1": true });
    expect(list.target.startsWith("/v1.47/containers/json?")).toBe(true);
    expect(list.answer).toBe("containers");
    const volumes = planRequest(scope, "GET", '/volumes?filters={"label":["x"]}', undefined);
    expect(JSON.parse(new URL(volumes.target, "http://x").searchParams.get("filters")!).label).toEqual(["x", "sand.broker=s1"]);
  });

  test("a container by name: the prefix and the ownership check", () => {
    const plan = planRequest(scope, "POST", "/v1.47/containers/workspace-db-1/start", undefined);
    expect(plan.target).toBe("/v1.47/containers/sand-s1-workspace-db-1/start");
    expect(plan.owned).toEqual([{ kind: "container", ref: "sand-s1-workspace-db-1" }]);
    const byId = planRequest(scope, "GET", `/containers/${"a".repeat(64)}/json`, undefined);
    expect(byId.owned[0]!.ref).toBe("a".repeat(64));
    expect(byId.answer).toBe("container");
    const create = planRequest(scope, "POST", "/containers/create?name=web", { Image: "nginx" });
    expect(create.target).toBe("/containers/create?name=sand-s1-web");
  });

  test("an exec instance must be of a container of the sandbox", () => {
    expect(planRequest(scope, "POST", "/exec/abc/start", {}).owned).toEqual([{ kind: "exec", ref: "abc" }]);
  });

  test("a new network is internal, with the prefix and the label; another driver is refused", () => {
    const plan = planRequest(scope, "POST", "/networks/create", { Name: "workspace_default", Labels: { "com.docker.compose.project": "workspace" } });
    expect(plan.body).toMatchObject({ Name: "sand-s1-workspace_default", Internal: true, Labels: { [LABEL_SANDBOX]: "s1", "com.docker.compose.project": "workspace" } });
    expect(refusal(() => planRequest(scope, "POST", "/networks/create", { Name: "x", Driver: "macvlan" })).status).toBe(403);
  });

  test("a network connect checks the container too", () => {
    const plan = planRequest(scope, "POST", "/networks/n1/connect", { Container: "web" });
    expect(plan.owned).toEqual([
      { kind: "network", ref: "sand-s1-n1" },
      { kind: "container", ref: "sand-s1-web" },
    ]);
    expect(plan.body).toEqual({ Container: "sand-s1-web" });
  });

  test("swarm and the other cluster APIs, system df and a build with the host network are refused", () => {
    for (const path of ["/swarm/init", "/services", "/nodes", "/secrets/create", "/plugins", "/system/df"]) {
      expect(refusal(() => planRequest(scope, "GET", path, undefined)).status).toBe(403);
    }
    expect(refusal(() => planRequest(scope, "POST", "/build?networkmode=host", undefined)).message).toContain("host network");
    // BuildKit: refused in every sandbox (docker-broker-policy.test.ts).
    expect(refusal(() => planRequest(scope, "POST", "/build?t=x&version=2", undefined)).message).toContain("BuildKit");
  });

  test("a classic build runs on the sandbox network with the proxy variables; BuildKit is refused", () => {
    const query = (target: string) => new URL(target, "http://x").searchParams;
    const classic = planRequest(scope, "POST", "/v1.47/build?t=x&buildargs=%7B%22A%22%3A%221%22%7D", undefined);
    expect(query(classic.target).get("networkmode")).toBe("sand-box-g1");
    expect(JSON.parse(query(classic.target).get("buildargs")!)).toEqual({ A: "1", https_proxy: "http://sand-proxy:3128" });
    expect(classic.owned).toEqual([]);
    const named = planRequest(scope, "POST", "/build?networkmode=mine", undefined);
    expect(query(named.target).get("networkmode")).toBe("sand-s1-mine");
    expect(named.owned).toEqual([{ kind: "network", ref: "sand-s1-mine" }]);
    expect(query(planRequest(scope, "POST", "/build?networkmode=none", undefined).target).get("networkmode")).toBe("none");
    const closed = { ...scope, closed: true };
    expect(refusal(() => planRequest(closed, "POST", "/build?version=2", undefined)).message).toContain("BuildKit");
    expect(refusal(() => planRequest(scope, "POST", "/build?version=2", undefined)).message).toContain("BuildKit");
    expect(query(planRequest(closed, "POST", "/build?version=1", undefined).target).get("networkmode")).toBe("sand-box-g1");
  });

  test("new objects get both labels; the labels of the agent that start with sand. go", () => {
    const volume = planRequest(scope, "POST", "/volumes/create", { Name: "v", Labels: { "sand.proxy.sandbox": "s1", keep: "1" } });
    expect((volume.body as { Labels: Record<string, string> }).Labels).toEqual({ keep: "1", [LABEL_SANDBOX]: "s1", [LABEL_BROKER]: "s1" });
    const container = planContainer(scope, { Image: "x", Labels: { "sand.broker": "other", "sand.generation": "1", "com.docker.compose.service": "db" } });
    expect(container.body.Labels).toEqual({ "com.docker.compose.service": "db", [LABEL_PORTS]: "[]", [LABEL_SANDBOX]: "s1", [LABEL_BROKER]: "s1" });
  });
});

describe("docker broker: the sandbox network", () => {
  test("no alias that starts with sand- and no fixed address on the sandbox network", () => {
    const plan = planContainer(scope, {
      Image: "x",
      HostConfig: { NetworkMode: "default" },
      NetworkingConfig: { EndpointsConfig: { default: { Aliases: ["sand-proxy", "SAND-docker", "web"], IPAMConfig: { IPv4Address: "172.20.0.2" } } } },
    });
    expect((plan.body.NetworkingConfig as { EndpointsConfig: Record<string, unknown> }).EndpointsConfig).toEqual({ "sand-box-g1": { Aliases: ["web"] } });
    const other = planContainer(scope, { Image: "x", NetworkingConfig: { EndpointsConfig: { "sand-box-g1": { Aliases: ["sand-sandbox"] } } } });
    expect((other.body.NetworkingConfig as { EndpointsConfig: Record<string, unknown> }).EndpointsConfig).toEqual({ "sand-box-g1": {} });
  });

  test("the allowed addresses: an address, or a name that resolves", async () => {
    expect(await isAllowed(undefined, "10.0.0.9")).toBe(true);
    expect(await isAllowed(["10.0.0.2"], "::ffff:10.0.0.2")).toBe(true);
    expect(await isAllowed(["10.0.0.2"], "10.0.0.3")).toBe(false);
    expect(await isAllowed(["localhost"], "127.0.0.1")).toBe(true);
    expect(await isAllowed(["no-such-name.invalid"], "127.0.0.1")).toBe(false);
  });
});

describe("docker broker: workspace binds", () => {
  const withWorkspace: BrokerScope = { ...scope, workspace: { volume: "sand-s1-workspace", dir: "/workspace" } };

  test("a path in the workspace is a mount of the workspace volume with the same subpath", () => {
    const plan = planContainer(withWorkspace, {
      Image: "x",
      HostConfig: {
        Binds: ["/workspace/app:/app:ro", "/workspace:/w", "data:/data"],
        Mounts: [{ Type: "bind", Source: "/workspace/app/src/", Target: "/src" }],
      },
    });
    const host = plan.body.HostConfig as { Binds: string[]; Mounts: unknown[] };
    expect(host.Binds).toEqual(["sand-s1-data:/data"]);
    expect(host.Mounts).toEqual([
      { Type: "volume", Source: "sand-s1-workspace", Target: "/src", ReadOnly: false, VolumeOptions: { Subpath: "app/src" } },
      { Type: "volume", Source: "sand-s1-workspace", Target: "/app", ReadOnly: true, VolumeOptions: { Subpath: "app" } },
      { Type: "volume", Source: "sand-s1-workspace", Target: "/w", ReadOnly: false },
    ]);
    // The workspace volume is not an object of the agent: the broker does not check or make it.
    expect(plan.volumes).toEqual(["sand-s1-data"]);
  });

  test("other paths, and a way out of the workspace, are refused", () => {
    for (const source of ["/etc", "/workspace/../etc", "/workspacex", "/var/run/docker.sock.real", "/state"]) {
      const error = refusal(() => planContainer(withWorkspace, { Image: "x", HostConfig: { Binds: [`${source}:/x`] } }));
      expect(error.status).toBe(403);
      expect(error.message).toContain("or a path in /workspace");
    }
    // With no workspace volume, each path is refused.
    expect(refusal(() => planContainer(scope, { Image: "x", HostConfig: { Binds: ["/workspace/app:/app"] } })).status).toBe(403);
  });

  test("the settings of the workspace and the egress", () => {
    const fromEnv = scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_WORKSPACE_VOLUME: "sand-x-workspace", SAND_BROKER_EGRESS: "closed" });
    expect(fromEnv.workspace).toEqual({ volume: "sand-x-workspace", dir: "/workspace" });
    expect(fromEnv.closed).toBe(true);
  });
});

describe("docker broker: the scoped socket (slice 3c)", () => {
  const socket = { volume: "sand-socket-s1-g1", file: "docker.sock", paths: ["/run/user/1000/docker.sock"] };
  const scoped: BrokerScope = { ...scope, workspace: { volume: "sand-s1-workspace", dir: "/workspace" }, socket };
  const scopedMount = (target: string) => ({ Type: "volume", Source: "sand-socket-s1-g1", Target: target, ReadOnly: true, VolumeOptions: { Subpath: "docker.sock" } });
  const mountsOf = (plan: ReturnType<typeof planContainer>) => (plan.body.HostConfig as { Binds: string[]; Mounts: unknown[] });

  test("a bind of the engine socket is a read-only mount of the scoped socket, at the same target", () => {
    const plan = planContainer(scoped, {
      Image: "testcontainers/ryuk",
      HostConfig: {
        Binds: ["/var/run/docker.sock:/var/run/docker.sock:rw", "/run/docker.sock:/tmp/engine.sock", "//var/run//docker.sock/:/x.sock"],
        Mounts: [{ Type: "bind", Source: "/run/user/1000/docker.sock", Target: "/var/run/docker.sock" }],
      },
    });
    const host = mountsOf(plan);
    expect(host.Binds).toEqual([]);
    expect(host.Mounts).toEqual([scopedMount("/var/run/docker.sock"), scopedMount("/var/run/docker.sock"), scopedMount("/tmp/engine.sock"), scopedMount("/x.sock")]);
    // The broker mounts the socket volume itself: the agent does not own it, and the broker does not check it.
    expect(plan.volumes).toEqual([]);
    // The engine socket is never a source.
    expect(JSON.stringify(plan.body)).not.toContain('"Source":"/');
  });

  test("a create with a subpath mount asks the engine for API 1.45 (Docker.DotNet sends an older version)", () => {
    const ryuk = { Image: "testcontainers/ryuk", HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock:rw"] } };
    expect(planRequest(scoped, "POST", "/v1.41/containers/create?name=ryuk", ryuk).target).toStartWith("/v1.45/containers/create?name=");
    expect(planRequest(scoped, "POST", "/v1.47/containers/create", ryuk).target).toBe("/v1.47/containers/create");
    expect(planRequest(scoped, "POST", "/containers/create", ryuk).target).toBe("/containers/create");
    // No subpath: the version of the client stays.
    expect(planRequest(scoped, "POST", "/v1.41/containers/create", { Image: "x", HostConfig: { Binds: ["data:/data"] } }).target).toBe("/v1.41/containers/create");
    expect(olderApi("/v1.9", "1.45")).toBe(true);
    expect(olderApi("/v2.0", "1.45")).toBe(false);
  });

  test("other paths stay as they were", () => {
    const plan = planContainer(scoped, { Image: "x", HostConfig: { Binds: ["/workspace/app:/var/run/docker.sock", "data:/data"] } });
    const host = mountsOf(plan);
    // A workspace path with the target of the socket is a workspace mount.
    expect(host.Mounts).toEqual([{ Type: "volume", Source: "sand-s1-workspace", Target: "/var/run/docker.sock", ReadOnly: false, VolumeOptions: { Subpath: "app" } }]);
    expect(host.Binds).toEqual(["sand-s1-data:/data"]);
    expect(refusal(() => planContainer(scoped, { Image: "x", HostConfig: { Binds: ["/etc:/etc"] } })).status).toBe(403);
  });

  test("the engine socket under another name is refused", () => {
    for (const source of ["/var/run/docker.sock.real", "/proc/1/root/var/run/docker.sock", "/host/var/run/docker.sock", "/var/run", "/run", "/var/run\\docker.sock"]) {
      const bind = refusal(() => planContainer(scoped, { Image: "x", HostConfig: { Binds: [`${source}:/var/run/docker.sock`] } }));
      expect(bind.status).toBe(403);
      const mount = refusal(() => planContainer(scoped, { Image: "x", HostConfig: { Mounts: [{ Type: "bind", Source: source, Target: "/s" }] } }));
      expect(mount.status).toBe(403);
    }
    // The socket volume by its name: a volume of the agent (with the prefix), not the socket volume.
    const named = planContainer(scoped, { Image: "x", HostConfig: { Mounts: [{ Type: "volume", Source: "sand-socket-s1-g1", Target: "/s" }] } });
    expect(named.volumes).toEqual(["sand-s1-sand-socket-s1-g1"]);
  });

  test("with no socket volume, a bind of the engine socket is refused", () => {
    const error = refusal(() => planContainer({ ...scope, workspace: scoped.workspace }, { Image: "x", HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock"] } }));
    expect(error.status).toBe(403);
    expect(error.message).toContain("not available");
  });

  test("the settings of the socket", () => {
    const fromEnv = scopeFromEnvironment({
      SAND_BROKER_SANDBOX: "x",
      SAND_BROKER_NETWORK: "n",
      SAND_BROKER_SOCKET_VOLUME: "sand-socket-x-g1",
      SAND_BROKER_SOCKET_PATHS: "/run/user/1000/docker.sock, relative.sock",
    });
    expect(fromEnv.socket).toEqual({ volume: "sand-socket-x-g1", file: "docker.sock", paths: ["/run/user/1000/docker.sock"] });
  });

  test.skipIf(process.platform === "win32")("the scoped socket answers as the broker, with no /sand/ports", async () => {
    const engine = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("OK") });
    const dir = mkdtempSync(join(tmpdir(), "sand-socket-"));
    const path = join(dir, "docker.sock");
    const broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port }, allowFrom: ["192.0.2.1"] }, "127.0.0.1:0", path);
    try {
      await broker.ready;
      const ping = await fetch("http://docker/_ping", { unix: path });
      expect(await ping.text()).toBe("OK");
      expect((await fetch("http://docker/sand/ports", { unix: path })).status).toBe(404);
      expect((await fetch("http://docker/v1.47/swarm", { unix: path })).status).toBe(403);
    } finally {
      broker.close();
      engine.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("docker broker: answers", () => {
  test("the names lose the prefix", () => {
    const container = rewriteAnswer(scope, "container", {
      Name: "/sand-s1-web",
      Mounts: [{ Name: "sand-s1-data", Type: "volume" }],
      NetworkSettings: { Networks: { "sand-s1-workspace_default": {}, "sand-box-g1": {} } },
      HostConfig: { NetworkMode: "sand-s1-workspace_default", Binds: ["sand-s1-data:/d"] },
    });
    expect(container).toEqual({
      Name: "/web",
      Mounts: [{ Name: "data", Type: "volume" }],
      NetworkSettings: { Networks: { workspace_default: {}, bridge: {} } },
      HostConfig: { NetworkMode: "workspace_default", Binds: ["data:/d"] },
    });
    expect(rewriteAnswer(scope, "volumes", { Volumes: [{ Name: "sand-s1-v" }], Warnings: null })).toEqual({ Volumes: [{ Name: "v" }], Warnings: null });
    expect(rewriteAnswer(scope, "volumes", { Volumes: null })).toEqual({ Volumes: [] });
    expect(rewriteAnswer(scope, "networks", [{ Name: "sand-s1-n" }])).toEqual([{ Name: "n" }]);
  });
});

describe("docker broker: settings", () => {
  test("the scope and the engine address", () => {
    expect(() => scopeFromEnvironment({})).toThrow("required");
    const fromEnv = scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_CPUS: "0.5", SAND_BROKER_ENV: '{"a":"b"}' });
    expect(fromEnv).toEqual({ sandbox: "x", network: "n", nanoCpus: 5e8, memoryBytes: 2048 * 1024 * 1024, pidsLimit: 2048, env: { a: "b" }, builder: DEFAULT_BUILDER });
    const custom = scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_BUILDKIT_IMAGE: "registry.example/buildkit@sha256:1", SAND_BROKER_BUILDKIT_KEEP_MB: "500" });
    expect(custom.builder).toEqual({ image: "registry.example/buildkit@sha256:1", keepMb: 500 });
    expect(scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_BUILDKIT_APPARMOR: "site-builder" }).builder).toEqual({ ...DEFAULT_BUILDER, apparmor: "site-builder" });
    const ca = "-----BEGIN CERTIFICATE-----\nMIIBsand\n-----END CERTIFICATE-----\n";
    expect(scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_BUILDKIT_CA: ca }).builder).toEqual({ ...DEFAULT_BUILDER, ca });
    // Not a certificate: no file in the builder.
    expect(scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_BUILDKIT_CA: "x" }).builder).toEqual(DEFAULT_BUILDER);
    expect(engineAddress(undefined)).toEqual({ path: "/var/run/docker.sock" });
    expect(engineAddress("tcp://h:2375")).toEqual({ host: "h", port: 2375 });
    expect(engineAddress("unix:///x.sock")).toEqual({ path: "/x.sock" });
  });

  test("the end of a request head: CRLF, or LF only as Docker.DotNet sends", () => {
    expect(headEnd(Buffer.from("GET /_ping HTTP/1.1\r\nHost: x\r\n\r\nbody"))).toEqual({ end: 28, separator: 4 });
    expect(headEnd(Buffer.from("GET /_ping HTTP/1.1\r\nUser-Agent: Docker.DotNet\nHost: x\n\r\n"))).toEqual({ end: 54, separator: 3 });
    expect(headEnd(Buffer.from("GET / HTTP/1.1\nHost: x\n\n"))).toEqual({ end: 22, separator: 2 });
    expect(headEnd(Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n"))).toBeNull();
  });

  test("dechunk, and a whole chunked body", () => {
    expect(dechunk(Buffer.from("3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n")).toString()).toBe("abcde");
    expect(chunkedComplete(Buffer.from("3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n"))).toBe(true);
    expect(chunkedComplete(Buffer.from("3\r\nabc\r\n2\r\nde\r\n0\r\n"))).toBe(false);
    expect(chunkedComplete(Buffer.from("3\r\nab"))).toBe(false);
  });
});

describe("docker broker: published ports", () => {
  const plan = (host: Record<string, unknown>, extra: Record<string, unknown> = {}) => planContainer(scope, { Image: "x", ...extra, HostConfig: host });
  const label = (p: ReturnType<typeof planContainer>) => JSON.parse((p.body.Labels as Record<string, string>)[LABEL_PORTS]!);

  test("a port with no host port, or 0, gets the first free port of the range; a fixed port stays", () => {
    const p = plan({ PortBindings: { "5432/tcp": [{ HostPort: "" }], "6379/tcp": [{ HostPort: "0" }], "80": [{ HostPort: "8080" }] } });
    // 30000/tcp is of another container; 30001/udp does not take 30001/tcp.
    const expected = [
      { container: "80/tcp", host: "8080" },
      { container: "5432/tcp", host: "30001" },
      { container: "6379/tcp", host: "30002" },
    ];
    expect(assignPorts(scope, p, ["30000/tcp", "30001/udp"])).toEqual(expected);
    expect(label(p)).toEqual(expected);
  });

  test("a host range, the range of the scope, -P with the exposed ports of the image, and no free port", () => {
    expect(assignPorts(scope, plan({ PortBindings: { "80/tcp": [{ HostPort: "8000-8002" }] } }), ["8000/tcp"])).toEqual([{ container: "80/tcp", host: "8001" }]);
    const small = { ...scope, portRange: [40000, 40001] as [number, number] };
    const all = planContainer(small, { Image: "x", ExposedPorts: { "9000/tcp": {} }, HostConfig: { PublishAllPorts: true } });
    expect(assignPorts(small, all, [], ["80/tcp", "9000/tcp"])).toEqual([
      { container: "9000/tcp", host: "40000" },
      { container: "80/tcp", host: "40001" },
    ]);
    const full = plan({ PortBindings: { "80/tcp": [{ HostPort: "" }] } });
    expect(refusal(() => assignPorts(small, full, ["40000/tcp", "40001/tcp"])).message).toContain("no free host port");
    expect(scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_PORT_RANGE: "100-200" }).portRange).toEqual([100, 200]);
    expect(() => scopeFromEnvironment({ SAND_BROKER_SANDBOX: "x", SAND_BROKER_NETWORK: "n", SAND_BROKER_PORT_RANGE: "9-1" })).toThrow("SAND_BROKER_PORT_RANGE");
  });

  test("each new container has the label: a label of the agent or the image gives no ports", () => {
    const p = planContainer(scope, { Image: "x", Labels: { [LABEL_PORTS]: '[{"container":"1/tcp","host":"1"}]' } });
    expect((p.body.Labels as Record<string, string>)[LABEL_PORTS]).toBe("[]");
  });

  test("start, restart and unpause are a start; stop, kill, pause and remove a change", () => {
    expect(planRequest(scope, "POST", "/v1.47/containers/db/start", undefined).lifecycle).toBe("start");
    expect(planRequest(scope, "POST", "/containers/db/restart?t=1", undefined).lifecycle).toBe("start");
    expect(planRequest(scope, "POST", "/containers/db/unpause", undefined).lifecycle).toBe("start");
    for (const action of ["stop", "kill", "pause"]) expect(planRequest(scope, "POST", `/containers/db/${action}`, undefined).lifecycle).toBe("change");
    expect(planRequest(scope, "DELETE", "/containers/db?force=1", undefined).lifecycle).toBe("change");
    expect(planRequest(scope, "GET", "/containers/db/json", undefined).lifecycle).toBeUndefined();
    expect(planRequest(scope, "POST", "/containers/db/attach", undefined).lifecycle).toBeUndefined();
  });

  test("inspect shows the bindings as an engine does: HostConfig always, NetworkSettings.Ports when it runs", () => {
    const labels = { [LABEL_PORTS]: JSON.stringify([{ container: "5432/tcp", host: "30001" }]) };
    const running = rewriteAnswer(scope, "container", {
      Name: "/sand-s1-db",
      State: { Running: true },
      Config: { Labels: labels, ExposedPorts: { "5432/tcp": {}, "9/tcp": {} } },
      HostConfig: { PortBindings: {} },
      NetworkSettings: { Ports: { "5432/tcp": null, "9/tcp": null }, Networks: {} },
    }) as { HostConfig: Record<string, unknown>; NetworkSettings: { Ports: Record<string, unknown> } };
    expect(running.HostConfig.PortBindings).toEqual({ "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "30001" }] });
    expect(running.NetworkSettings.Ports).toEqual({ "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "30001" }], "9/tcp": null });
    const stopped = rewriteAnswer(scope, "container", {
      State: { Running: false },
      Config: { Labels: labels },
      HostConfig: {},
      NetworkSettings: { Ports: {} },
    }) as { HostConfig: Record<string, unknown>; NetworkSettings: { Ports: Record<string, unknown> } };
    expect(stopped.HostConfig.PortBindings).toEqual({ "5432/tcp": [{ HostIp: "0.0.0.0", HostPort: "30001" }] });
    expect(stopped.NetworkSettings.Ports).toEqual({});
  });

  test("a list shows the ports of a running container", () => {
    const labels = { [LABEL_PORTS]: JSON.stringify([{ container: "5432/tcp", host: "5432" }]) };
    const list = rewriteAnswer(scope, "containers", [
      { Names: ["/sand-s1-db"], State: "running", Labels: labels, Ports: [{ PrivatePort: 5432, Type: "tcp" }, { PrivatePort: 9, Type: "tcp" }] },
      { Names: ["/sand-s1-old"], State: "exited", Labels: labels, Ports: [] },
    ]) as { Ports: unknown[] }[];
    expect(list[0]!.Ports).toEqual([{ PrivatePort: 9, Type: "tcp" }, { IP: "0.0.0.0", PrivatePort: 5432, PublicPort: 5432, Type: "tcp" }]);
    expect(list[1]!.Ports).toEqual([]);
  });

  test("the entries of /sand/ports: running containers of the sandbox, the address on the sandbox network, the Compose names", () => {
    const entries = portEntries(scope, [
      {
        Id: "c1",
        Names: ["/sand-s1-proj-db-1"],
        State: "running",
        Labels: {
          [LABEL_BROKER]: "s1",
          [LABEL_PORTS]: JSON.stringify([{ container: "5432/tcp", host: "5432" }, { container: "53/udp", host: "5353" }]),
          "com.docker.compose.service": "db",
          "com.docker.compose.project": "proj",
        },
        NetworkSettings: { Networks: { "sand-box-g1": { IPAddress: "172.30.0.5" }, "sand-s1-proj_default": { IPAddress: "172.31.0.2" } } },
      },
      { Id: "c2", Names: ["/sand-s1-x"], State: "exited", Labels: { [LABEL_BROKER]: "s1", [LABEL_PORTS]: '[{"container":"80/tcp","host":"80"}]' } },
      { Id: "c3", Names: ["/other"], State: "running", Labels: { [LABEL_BROKER]: "s2", [LABEL_PORTS]: '[{"container":"80/tcp","host":"81"}]' } },
    ]);
    expect(entries).toEqual([
      { container: "proj-db-1", id: "c1", address: "172.30.0.5", containerPort: 53, hostPort: 5353, protocol: "udp", service: "db", project: "proj" },
      { container: "proj-db-1", id: "c1", address: "172.30.0.5", containerPort: 5432, hostPort: 5432, protocol: "tcp", service: "db", project: "proj" },
    ]);
    // The routes of the forwarder: only TCP, one for each address to listen on, with the names.
    expect(routesOf(entries, ["127.0.0.1", "::1"])).toEqual([
      {
        listen: { host: "127.0.0.1", port: 5432 },
        target: { container: "proj-db-1", id: "c1", address: "172.30.0.5", port: 5432, protocol: "tcp" },
        names: { container: "proj-db-1", service: "db", project: "proj" },
      },
      {
        listen: { host: "::1", port: 5432 },
        target: { container: "proj-db-1", id: "c1", address: "172.30.0.5", port: 5432, protocol: "tcp" },
        names: { container: "proj-db-1", service: "db", project: "proj" },
      },
    ]);
    expect(brokerAddress("tcp://sand-docker:2375")).toEqual({ host: "sand-docker", port: 2375 });
    expect(() => brokerAddress("unix:///var/run/docker.sock")).toThrow("tcp://");
  });
});

/** A TCP server that answers each line with "echo:<line>", and its port. */
async function echoServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => socket.on("data", (data) => socket.write(`echo:${data}`)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as { port: number }).port };
}

/** Send "hi" to 127.0.0.1:<port>: the answer, or the error code. `written`: the write of "hi" is done. */
function ask(port: number, written?: () => void): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port }, () => socket.write("hi", () => written?.()));
    socket.on("data", (data) => {
      resolve(data.toString());
      socket.destroy();
    });
    socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
  });
}

describe("docker ports: the forwarder", () => {
  test("listens for each route, pipes to the dial, and stops when the route goes", async () => {
    const echo = await echoServer();
    const dialed: string[] = [];
    // A dial of another backend (for example a tunnel): here a socket to the echo server.
    const forwarder = new Forwarder({
      dial: (target) => {
        dialed.push(`${target.container}:${target.port}`);
        return connect({ host: "127.0.0.1", port: echo.port });
      },
      log: () => {},
    });
    // Port 0: the system gives a port that no other process has (a port picked before the listen can be taken).
    const route: Route = {
      listen: { host: "127.0.0.1", port: 0 },
      target: { container: "db", id: "c1", address: "10.0.0.2", port: 5432, protocol: "tcp" },
      names: { container: "db" },
    };
    try {
      await forwarder.apply([route]);
      const port = listenPort(forwarder, route)!;
      expect(port).toBeGreaterThan(0);
      expect(await ask(port)).toBe("echo:hi");
      expect(dialed).toEqual(["db:5432"]);
      expect(forwarder.routes()).toHaveLength(1);
      await forwarder.apply([]);
      expect(await ask(port)).toBe("ECONNREFUSED");
      expect(forwarder.routes()).toEqual([]);
    } finally {
      forwarder.close();
      echo.server.close();
    }
  });

  test("a slow dial (a tunnel) loses no data of a client that speaks first", async () => {
    const echo = await echoServer();
    // The dial (a tunnel) ends only after the client wrote its data: the data comes before the connection to the target.
    let written!: () => void;
    const clientWrote = new Promise<void>((resolve) => (written = resolve));
    const forwarder = new Forwarder({
      dial: async () => {
        await clientWrote;
        return connect({ host: "127.0.0.1", port: echo.port });
      },
      log: () => {},
    });
    const route: Route = { listen: { host: "127.0.0.1", port: 0 }, target: { container: "db", id: "c1", address: "", port: 5432, protocol: "tcp" }, names: { container: "db" } };
    try {
      await forwarder.apply([route]);
      expect(await ask(listenPort(forwarder, route)!, written)).toBe("echo:hi");
    } finally {
      forwarder.close();
      echo.server.close();
    }
  });

  test("a port in use: no listener, and a later apply tries again", async () => {
    const busy = await echoServer();
    const lines: string[] = [];
    const forwarder = new Forwarder({ dial: () => connect({ host: "127.0.0.1", port: busy.port }), log: (line) => lines.push(line) });
    const route: Route = { listen: { host: "127.0.0.1", port: busy.port }, target: { container: "x", id: "1", address: "", port: 1, protocol: "tcp" }, names: { container: "x" } };
    await forwarder.apply([route]);
    await forwarder.apply([route]);
    expect(forwarder.routes()).toEqual([]);
    expect(lines.filter((line) => line.includes("cannot listen"))).toHaveLength(1);
    forwarder.close();
    busy.server.close();
  });
});

describe("docker broker: /sand/ports with a fake engine", () => {
  test("the long poll, the host ports of a create, a start that waits for the forwarder, and a port conflict", async () => {
    const echo = await echoServer();
    type Fake = { Id: string; Name: string; running: boolean; Labels: Record<string, string> };
    const containers = new Map<string, Fake>();
    containers.set("a1", { Id: "a1", Name: "/sand-s1-old", running: true, Labels: { [LABEL_BROKER]: "s1", [LABEL_PORTS]: '[{"container":"80/tcp","host":"30000"}]' } });
    const engine = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        url.pathname = url.pathname.replace(/^\/v[\d.]+\//, "/");
        const parts = url.pathname.split("/");
        if (url.pathname === "/containers/json") {
          const runningOnly = (JSON.parse(url.searchParams.get("filters") ?? "{}") as { status?: string[] }).status?.includes("running");
          return Response.json(
            [...containers.values()]
              .filter((c) => !runningOnly || c.running)
              .map((c) => ({ Id: c.Id, Names: [c.Name], State: c.running ? "running" : "created", Labels: c.Labels, NetworkSettings: { Networks: { "sand-box-g1": { IPAddress: "127.0.0.1" } } } })),
          );
        }
        if (url.pathname === "/containers/create") {
          const body = (await request.json()) as { Labels: Record<string, string> };
          const id = `c${containers.size}`;
          containers.set(id, { Id: id, Name: `/${url.searchParams.get("name")}`, running: false, Labels: body.Labels });
          return Response.json({ Id: id, Warnings: [] }, { status: 201 });
        }
        const container = [...containers.values()].find((c) => c.Id === parts[2] || c.Name === `/${parts[2]}`);
        if (!container) return Response.json({ message: "no such container" }, { status: 404 });
        if (parts[3] === "json") return Response.json({ Id: container.Id, Name: container.Name, State: { Running: container.running }, Config: { Labels: container.Labels } });
        if (parts[3] === "start") {
          container.running = true;
          return new Response(null, { status: 204 });
        }
        return new Response("?", { status: 400 });
      },
    });
    const broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
    const port = (await broker.ready).port!;
    const base = `http://127.0.0.1:${port}`;
    const forwarder = new Forwarder({ dial: () => connect({ host: "127.0.0.1", port: echo.port }), log: () => {} });
    const controller = new AbortController();
    try {
      // The first answer: at once, the port of the running container.
      const first = await fetchPorts({ host: "127.0.0.1", port }, "", 2000);
      expect(first.ports.map((entry) => [entry.container, entry.hostPort])).toEqual([["old", 30000]]);
      // A long poll with the current version waits until the time is over (a timer never fires early; a busy machine
      // only makes the wait longer), and gives the same version.
      const started = performance.now();
      const unchanged = await fetchPorts({ host: "127.0.0.1", port }, `${first.epoch}:${first.version}`, 300);
      expect(performance.now() - started).toBeGreaterThanOrEqual(250);
      expect(unchanged.version).toBe(first.version);

      // A create with a random port: the first free port of the range (30000 is in use).
      const created = await fetch(`${base}/v1.47/containers/create?name=web`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ Image: "x", HostConfig: { PortBindings: { "8080/tcp": [{ HostPort: "" }] } } }),
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { Id: string }).Id;
      expect(JSON.parse(containers.get(id)!.Labels[LABEL_PORTS]!)).toEqual([{ container: "8080/tcp", host: "30001" }]);

      // The forwarder runs; the answer of the start comes after it listens on the new port. Port 0: the system gives
      // the port of the listener (a port picked before the listen can be taken by another process).
      const mapped = (route: Route): Route => ({ ...route, listen: { ...route.listen, port: 0 } });
      let applied!: () => void;
      const firstApply = new Promise<void>((resolve) => (applied = resolve));
      const run = runForwarder({
        broker: { host: "127.0.0.1", port },
        forwarder: {
          apply: async (routes: Route[]) => {
            await forwarder.apply(routes.filter((route) => route.target.port === 8080).map(mapped));
            applied();
          },
          close: () => forwarder.close(),
        } as unknown as Forwarder,
        waitMs: 2000,
        signal: controller.signal,
        log: () => {},
      });
      // The forwarder has its first list (it polls the broker): the start waits for its next apply.
      await firstApply;
      const start = await fetch(`${base}/containers/web/start`, { method: "POST" });
      expect(start.status).toBe(204);
      const route = forwarder.routes().find((entry) => entry.target.port === 8080);
      expect(route).toBeDefined();
      expect(await ask(listenPort(forwarder, route!)!)).toBe("echo:hi");

      // The inspect shows the binding.
      const inspect = (await (await fetch(`${base}/containers/web/json`)).json()) as { State: unknown; HostConfig?: unknown; Config: unknown };
      expect(inspect.Config).toBeDefined();

      // A second container with host port 30001: its start is refused while web runs.
      containers.set("z9", { Id: "z9", Name: "/sand-s1-dup", running: false, Labels: { [LABEL_BROKER]: "s1", [LABEL_PORTS]: '[{"container":"1/tcp","host":"30001"}]' } });
      const conflict = await fetch(`${base}/containers/dup/start`, { method: "POST" });
      expect(conflict.status).toBe(500);
      expect(((await conflict.json()) as { message: string }).message).toContain("port is already allocated");

      // A create as Docker.DotNet (Testcontainers for .NET) sends it: header lines with LF only, a chunked JSON body,
      // and host port 0.
      const json = JSON.stringify({ Image: "postgres", Cmd: ["postgres"], HostConfig: { PortBindings: { "5432/tcp": [{ HostPort: "0" }] } } });
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port }, () => {
          socket.write("POST /containers/create HTTP/1.1\r\nUser-Agent: Docker.DotNet\nHost: x\nConnection: close\nContent-Type: application/json; charset=utf-8\nTransfer-Encoding: chunked\r\n\r\n");
          socket.write(`${json.length.toString(16)}\r\n${json}\r\n0\r\n\r\n`);
        });
        const chunks: Buffer[] = [];
        socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        socket.on("end", () => resolve(Buffer.concat(chunks).toString()));
        socket.on("error", reject);
      });
      expect(raw.split("\r\n")[0]).toBe("HTTP/1.1 201 OK");
      const tc = [...containers.values()].at(-1)!;
      expect(JSON.parse(tc.Labels[LABEL_PORTS]!)).toEqual([{ container: "5432/tcp", host: "30002" }]);
      controller.abort();
      await run;
    } finally {
      controller.abort();
      forwarder.close();
      broker.close();
      engine.stop(true);
      echo.server.close();
    }
  }, 20_000);
});

// == With a real engine: the docker CLI through the broker. Needs a Linux engine on /var/run/docker.sock.

function engineSocketIsAvailable(): boolean {
  if (process.env.SAND_TEST_DOCKER === "0" || process.platform === "win32" || !existsSync("/var/run/docker.sock")) return false;
  try {
    const result = Bun.spawnSync(["docker", "info", "--format", "{{.OSType}}"], { timeout: 15_000 });
    return result.exitCode === 0 && result.stdout.toString().trim() === "linux";
  } catch {
    return false;
  }
}

if (engineSocketIsAvailable()) {
  describe("docker broker: the docker CLI through the broker", () => {
    const id = `t${Date.now().toString(36)}`;
    const network = `sand-brokertest-${id}`;
    const brokers: { close: () => void }[] = [];
    let hostA = "";
    let hostB = "";
    let dir = "";
    const workspaceVolume = `sand-${id}a-workspace`;

    // Async: the broker runs in this process, so a sync spawn would block it.
    const docker = async (host: string, args: string[], cwd?: string) => {
      const child = Bun.spawn(["docker", ...args], { env: { ...process.env, DOCKER_HOST: host }, cwd, stdout: "pipe", stderr: "pipe", timeout: 120_000 });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, out: out.trim(), err: err.trim() };
    };

    beforeAll(async () => {
      Bun.spawnSync(["docker", "network", "create", network]);
      // The workspace volume of sandbox A, with a script for Postgres in /workspace/initdb.
      Bun.spawnSync(["docker", "volume", "create", workspaceVolume]);
      const sql = "create table t (v text); insert into t values ('from-workspace');";
      const seeded = Bun.spawnSync(["docker", "run", "--rm", "-v", `${workspaceVolume}:/workspace`, "alpine:latest", "sh", "-c", `mkdir -p /workspace/initdb && echo "${sql}" > /workspace/initdb/init.sql`]);
      if (seeded.exitCode !== 0) throw new Error(seeded.stderr.toString());
      for (const sandbox of [`${id}a`, `${id}b`]) {
        // Sandbox A has a workspace volume: a bind of /workspace/... is a mount of it.
        const workspace = sandbox.endsWith("a") ? { volume: workspaceVolume, dir: "/workspace" } : undefined;
        const broker = startBroker({ scope: { ...scope, sandbox, network, env: {}, workspace }, engine: { path: "/var/run/docker.sock" } }, "127.0.0.1:0");
        brokers.push(broker);
        const { port } = await broker.ready;
        if (sandbox.endsWith("a")) hostA = `tcp://127.0.0.1:${port}`;
        else hostB = `tcp://127.0.0.1:${port}`;
      }
      dir = mkdtempSync(join(tmpdir(), "sand-broker-"));
      writeFileSync(
        join(dir, "compose.yaml"),
        "services:\n  app:\n    image: alpine:latest\n    command: sleep 300\n    volumes: [data:/data]\n    ports: ['18080:8080']\nvolumes:\n  data: {}\n",
      );
      // A project with Postgres: the script comes from the workspace (a bind of /workspace/initdb), the data in a
      // named volume, a published port, and a client that connects by the service name.
      mkdirSync(join(dir, "pg"));
      writeFileSync(
        join(dir, "pg", "compose.yaml"),
        [
          "services:",
          "  db:",
          "    image: postgres:16-alpine",
          "    environment: { POSTGRES_PASSWORD: pw }",
          "    ports: ['5432:5432']",
          "    volumes: ['/workspace/initdb:/docker-entrypoint-initdb.d:ro', 'pgdata:/var/lib/postgresql/data']",
          "    healthcheck: { test: ['CMD', 'pg_isready', '-U', 'postgres'], interval: 1s, timeout: 3s, retries: 60 }",
          "  client:",
          "    image: postgres:16-alpine",
          "    profiles: [client]",
          "    environment: { PGPASSWORD: pw }",
          "    depends_on: { db: { condition: service_healthy } }",
          "volumes:",
          "  pgdata: {}",
          "",
        ].join("\n"),
      );
      writeFileSync(join(dir, "pg", "Dockerfile"), "FROM alpine:latest\nRUN echo built-on-the-sandbox-network > /built\n");
    }, 120_000);

    afterAll(async () => {
      await docker(hostA, ["compose", "-p", "workspace", "down", "-v", "-t", "1"], dir);
      await docker(hostA, ["compose", "-p", "pg", "down", "-v", "-t", "1"], join(dir, "pg"));
      await docker(hostA, ["rmi", "-f", `sand-broker-build-${id}`]);
      Bun.spawnSync(["docker", "volume", "rm", "-f", workspaceVolume]);
      for (const broker of brokers) broker.close();
      Bun.spawnSync(["docker", "network", "rm", network]);
      rmSync(dir, { recursive: true, force: true });
    }, 60_000);

    test("run gives its output; a privileged container is refused", async () => {
      expect((await docker(hostA, ["run", "--rm", "alpine:latest", "echo", "hello"])).out).toBe("hello");
      const refused = await docker(hostA, ["run", "--rm", "--privileged", "alpine:latest", "true"]);
      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain("sand: privileged containers are not allowed");
    }, 120_000);

    test("compose up, exec and ps see the names without the prefix; another sandbox sees nothing", async () => {
      const up = await docker(hostA, ["compose", "-p", "workspace", "up", "-d"], dir);
      expect(up.code, up.err).toBe(0);
      expect((await docker(hostA, ["compose", "-p", "workspace", "exec", "-T", "app", "sh", "-c", "echo in-$(hostname) > /data/x; cat /data/x"], dir)).out).toStartWith("in-");
      expect((await docker(hostA, ["ps", "--format", "{{.Names}}"])).out).toBe("workspace-app-1");
      expect((await docker(hostA, ["volume", "ls", "--format", "{{.Name}}"])).out).toBe("workspace_data");
      // The engine name has the prefix; the published port is not bound on the engine host.
      const engine = Bun.spawnSync(["docker", "inspect", `sand-${id}a-workspace-app-1`, "--format", "{{json .HostConfig.PortBindings}} {{index .Config.Labels \"sand.publish\"}}"]);
      expect(engine.stdout.toString().trim()).toBe('{} [{"container":"8080/tcp","host":"18080"}]');
      // Sandbox B: an empty list, and "no such container" for A's container.
      expect((await docker(hostB, ["ps", "-a", "--format", "{{.Names}}"])).out).toBe("");
      expect((await docker(hostB, ["logs", "workspace-app-1"])).err).toContain("No such container");
      expect((await docker(hostB, ["logs", `sand-${id}a-workspace-app-1`])).err).toContain("No such container");
      // Sandbox B: a Compose project with the same name does not touch A's project.
      expect((await docker(hostB, ["compose", "-p", "workspace", "ps", "-q"], dir)).out).toBe("");
    }, 240_000);

    test("compose with Postgres: the workspace bind, a client connects, and the objects have the labels of the sandbox", async () => {
      const pg = join(dir, "pg");
      const up = await docker(hostA, ["compose", "-p", "pg", "up", "-d", "--wait", "db"], pg);
      expect(up.code, up.err).toBe(0);
      const query = await docker(hostA, ["compose", "-p", "pg", "run", "--rm", "client", "psql", "-h", "db", "-U", "postgres", "-tAc", "select v from t"], pg);
      expect(query.out, query.err).toBe("from-workspace");
      // In the engine: the workspace volume with the subpath, and the labels of the sandbox on each object of the agent.
      const engine = Bun.spawnSync(["docker", "inspect", `sand-${id}a-pg-db-1`, "--format", '{{json .Mounts}}|{{index .Config.Labels "sand.sandbox"}}|{{index .Config.Labels "sand.broker"}}']);
      const [mounts, sandboxLabel, brokerLabel] = engine.stdout.toString().trim().split("|");
      const mounted = JSON.parse(mounts!) as { Name?: string; Destination: string }[];
      expect(mounted.some((mount) => mount.Name === workspaceVolume && mount.Destination === "/docker-entrypoint-initdb.d")).toBe(true);
      expect([sandboxLabel, brokerLabel]).toEqual([`${id}a`, `${id}a`]);
      const labelled = (kind: string) =>
        Bun.spawnSync(["docker", kind, "ls", "--quiet", "--filter", `label=sand.broker=${id}a`]).stdout.toString().trim().split(/\s+/).filter(Boolean);
      expect(labelled("volume").length).toBeGreaterThanOrEqual(1);
      expect(labelled("network").length).toBeGreaterThanOrEqual(1);
      // A path of the engine host stays refused.
      const host = await docker(hostA, ["run", "--rm", "-v", "/etc:/x", "alpine:latest", "true"]);
      expect(host.err).toContain("sand: bind mounts of paths are not allowed");
      // The workspace volume itself is not an object of the agent.
      expect((await docker(hostA, ["volume", "rm", "workspace"])).err.toLowerCase()).toContain("no such volume");
    }, 300_000);

    test("a classic build runs its steps on the sandbox network", async () => {
      const built = await docker(hostA, ["build", "-q", "-t", `sand-broker-build-${id}`, "."], join(dir, "pg"));
      expect(built.code, built.err).toBe(0);
      expect((await docker(hostA, ["run", "--rm", `sand-broker-build-${id}`, "cat", "/built"])).out).toBe("built-on-the-sandbox-network");
      // The tag is in the namespace of sandbox A: the engine has no shared name, and sandbox B does not see it.
      const repository = `sand.invalid/${id}a/sand-broker-build-${id}:latest`;
      expect(Bun.spawnSync(["docker", "image", "inspect", "--format", "{{index .Config.Labels \"sand.broker\"}}", repository]).stdout.toString().trim()).toBe(`${id}a`);
      expect(Bun.spawnSync(["docker", "image", "inspect", `sand-broker-build-${id}`]).exitCode).not.toBe(0);
      expect((await docker(hostA, ["images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=sand-broker-build-${id}`])).out).toBe(`sand-broker-build-${id}:latest`);
      expect((await docker(hostA, ["image", "inspect", "--format", "{{json .RepoTags}}", `sand-broker-build-${id}`])).out).toBe(`["sand-broker-build-${id}:latest"]`);
      expect((await docker(hostB, ["image", "inspect", `sand-broker-build-${id}`])).code).not.toBe(0);
      // A tag of sandbox A does not take a name of sandbox B.
      expect((await docker(hostA, ["tag", `sand-broker-build-${id}`, `shadow-${id}:1`])).code).toBe(0);
      expect((await docker(hostB, ["image", "inspect", `shadow-${id}:1`])).code).not.toBe(0);
      expect((await docker(hostA, ["rmi", `shadow-${id}:1`])).out).toContain(`Untagged: shadow-${id}:1`);
      // A load, and a network on a bridge of the host, are refused.
      expect((await docker(hostA, ["load", "-i", "/dev/null"])).err).toContain("docker load is not available");
      expect((await docker(hostA, ["network", "create", "-o", "com.docker.network.bridge.name=docker0", `n-${id}`])).err).toContain("not allowed");
    }, 300_000);
  });
} else {
  describe("docker broker: the docker CLI through the broker", () => {
    test.skip("no Linux engine on /var/run/docker.sock", () => {});
  });
}
