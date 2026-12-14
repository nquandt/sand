import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  BROKER_HOST,
  BUILD_PROXY_FILTER,
  BUILD_PROXY_SCRIPT,
  buildProxies,
  DockerBackend,
  LABEL_BROKER,
  PROXY_ENV,
  SANDBOX_ALIAS,
  brokerName,
  brokerOf,
  brokerRunArgs,
  socketVolumeName,
  brokerSettings,
} from "../src/backends/docker.ts";

// The plan of the Docker broker container of a placement (docs/docker-design.md, slice 2). The real engine test of
// the broker path is in test/docker-broker.test.ts; this file checks the containers, networks and labels that the
// backend asks for.

describe("docker backend: the broker settings", () => {
  test("names, limits and the proxy variables", () => {
    const open = brokerSettings("box", 3, {}, { mode: "open", allowHosts: [] }, false);
    expect(open).toEqual({ container: "sand-box-g3-docker", network: "sand-box-g3", closed: false, cpus: 2, memoryMb: 2048, env: {} });
    const closed = brokerSettings("box", 3, { limits: { cpus: 1, memoryMb: 1024 } }, { mode: "deny", allowHosts: [] }, true);
    expect(closed.closed).toBe(true);
    expect(closed.cpus).toBe(1);
    expect(closed.memoryMb).toBe(1024);
    // The proxy variables, but not the certificate paths of the sandbox (the images of the agent do not have them).
    expect(closed.env as Record<string, string | undefined>).toEqual({
      HTTP_PROXY: PROXY_ENV.HTTP_PROXY,
      HTTPS_PROXY: PROXY_ENV.HTTPS_PROXY,
      http_proxy: PROXY_ENV.http_proxy,
      https_proxy: PROXY_ENV.https_proxy,
      NO_PROXY: PROXY_ENV.NO_PROXY,
      no_proxy: PROXY_ENV.no_proxy,
    });
    expect(PROXY_ENV.NO_PROXY).toContain("sand-docker");
    expect(brokerName("box", 3)).toBe("sand-box-g3-docker");
    expect(brokerOf({ "sand.docker": JSON.stringify(open) })).toEqual(open);
    expect(brokerOf({})).toBeNull();
  });

  test("the broker container: the engine socket, locked down, on the network of the placement", () => {
    const settings = brokerSettings("box", 2, {}, { mode: "deny", allowHosts: [] }, true);
    const args = brokerRunArgs("sbx_1", 2, settings, "sand-base:17", "/var/run/docker.sock");
    const pairs = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]!] : []));
    expect(pairs("--name")).toEqual(["sand-box-g2-docker"]);
    expect(pairs("--network")).toEqual(["sand-box-g2"]);
    expect(pairs("--network-alias")).toEqual(["sand-docker"]);
    // The engine socket, and the volume of the scoped socket (slice 3c): not the engine socket.
    expect(pairs("--volume")).toEqual(["/var/run/docker.sock:/var/run/docker.sock", "sand-socket-sbx_1-g2:/sand-socket"]);
    expect(socketVolumeName("sbx_1", 2)).toBe("sand-socket-sbx_1-g2");
    // The agent names have the prefix "sand-sbx_1-": the agent cannot name the socket volume.
    expect(socketVolumeName("sbx_1", 2).startsWith("sand-sbx_1-")).toBe(false);
    expect(pairs("--cap-drop")).toEqual(["ALL"]);
    expect(pairs("--security-opt")).toEqual(["no-new-privileges"]);
    // The authority of the proxy, for the BuildKit builder: only when there is one.
    expect(pairs("--env").some((pair) => pair.startsWith("SAND_BROKER_BUILDKIT_CA="))).toBe(false);
    const ca = "-----BEGIN CERTIFICATE-----\nMIIBsand\n-----END CERTIFICATE-----\n";
    const withCa = brokerRunArgs("sbx_1", 2, settings, "sand-base:17", "/var/run/docker.sock", ca);
    expect(withCa.flatMap((arg, i) => (arg === "--env" ? [withCa[i + 1]!] : []))).toContain(`SAND_BROKER_BUILDKIT_CA=${ca}`);
    expect(pairs("--restart")).toEqual(["unless-stopped"]);
    expect(pairs("--memory")).toEqual(["256m"]);
    expect(args).toContain("--read-only");
    // The labels of the proxy: the removal of the placement removes the broker.
    expect(pairs("--label")).toEqual(["sand.proxy.sandbox=sbx_1", "sand.proxy.generation=2"]);
    const env = Object.fromEntries(pairs("--env").map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]));
    expect(env).toMatchObject({
      SAND_BROKER_SANDBOX: "sbx_1",
      SAND_BROKER_NETWORK: "sand-box-g2",
      SAND_BROKER_ALLOW_FROM: SANDBOX_ALIAS,
      SAND_BROKER_CPUS: "2",
      SAND_BROKER_MEMORY_MB: "2048",
      SAND_BROKER_WORKSPACE_VOLUME: "sand-sbx_1-workspace",
      SAND_BROKER_WORKSPACE_DIR: "/workspace",
      SAND_BROKER_EGRESS: "closed",
      SAND_BROKER_SOCKET_LISTEN: "/sand-socket/docker.sock",
      SAND_BROKER_SOCKET_VOLUME: "sand-socket-sbx_1-g2",
      SAND_BROKER_SOCKET_FILE: "docker.sock",
      SAND_BROKER_SOCKET_PATHS: "/var/run/docker.sock",
    });
    expect(JSON.parse(env.SAND_BROKER_ENV!)).toEqual(settings.env);
    expect(args.slice(-3)).toEqual(["--entrypoint", "/usr/local/bin/sand-docker-broker", "sand-base:17"]);
  });
});

// A fake Docker client (a shell script) that writes each command to a file. Linux and macOS only.
const dir = mkdtempSync(join(tmpdir(), "sand-docker-broker-plan-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fakeDocker(recipe: string, options: { broker?: boolean; pidsLimit?: number } = {}): { backend: DockerBackend; calls: () => string[][] } {
  const log = join(dir, `calls-${recipe}-${Math.random().toString(36).slice(2)}`);
  const fake = join(dir, `docker-${Math.random().toString(36).slice(2)}`);
  writeFileSync(
    fake,
    `#!/bin/sh
printf '%s\\037' "$@" >> '${log}'; printf '\\n' >> '${log}'
case "$1 $2" in
  "volume inspect"|"network inspect") exit 1 ;;
  "image inspect") echo '${recipe}' ;;
  "logs "*) echo 'sand-docker-broker: sandbox x on 2375' ;;
  "run "*) echo 0123456789abcdef ;;
  "ps "*) ;;
  "inspect "*) echo "Error: No such object" >&2; exit 1 ;;
  "exec "*) case "$*" in *"sand-docker-ports ca"*) echo '-----BEGIN CERTIFICATE-----' ;; *) echo 'not a certificate' ;; esac ;;
esac
exit 0
`,
  );
  chmodSync(fake, 0o755);
  return {
    backend: new DockerBackend({ docker: fake, broker: true, engineSocket: "/run/docker.sock", ...options }),
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\x1f").slice(0, -1)),
  };
}

describe("docker backend: the sandboxes of the local agent", () => {
  test.skipIf(process.platform === "win32")("pidsLimit: the sandbox container gets --pids-limit; with the broker off, no broker and no network", async () => {
    const { backend, calls } = fakeDocker("17", { broker: false, pidsLimit: 4096 });
    await backend.create({ sandboxId: "sbx_7", generation: 1, spec: { name: "agent", backend: "docker", image: "sand-base:17", limits: { cpus: 2, memoryMb: 4096 } } });
    const runs = calls().filter((args) => args[0] === "run");
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    const value = (flag: string) => run[run.indexOf(flag) + 1];
    expect([value("--pids-limit"), value("--cpus"), value("--memory")]).toEqual(["4096", "2", "4096m"]);
    expect(run.join(" ")).not.toContain("DOCKER_HOST");
    expect(calls().some((args) => args[0] === "network")).toBe(false);
  });

  test.skipIf(process.platform === "win32")("objectsOf: the volumes and the containers of an ID, with their labels", async () => {
    const fake = join(dir, `docker-objects-${Math.random().toString(36).slice(2)}`);
    writeFileSync(fake, `#!/bin/sh
case "$1 $2" in
  "volume inspect") case "$*" in *sand-sbx_8-workspace*) echo '{"sand.sandbox":"sbx_8"}' ;; *) exit 1 ;; esac ;;
  "ps --all") echo c0ffee ;;
  "inspect --type") echo '{"Id":"c0ffee","Name":"/sand-box-sbx_8-g1","State":{"Running":false,"Paused":false},"Config":{"Labels":{"sand.sandbox":"sbx_8","sand.computer":"cmp_1"}}}' ;;
esac
exit 0
`);
    chmodSync(fake, 0o755);
    const backend = new DockerBackend({ docker: fake, broker: false });
    expect(await backend.objectsOf("sbx_8")).toEqual([
      { name: "sand-sbx_8-workspace", labels: { "sand.sandbox": "sbx_8" } },
      { name: "sand-box-sbx_8-g1", labels: { "sand.sandbox": "sbx_8", "sand.computer": "cmp_1" } },
    ]);
  });
});

describe("docker backend: create with the broker", () => {
  test.skipIf(process.platform === "win32")("an image of recipe 17: the network, the broker, then the sandbox with DOCKER_HOST", async () => {
    const { backend, calls } = fakeDocker("17");
    await backend.create({ sandboxId: "sbx_1", generation: 1, spec: { name: "box", backend: "docker", image: "sand-base:17" } });
    const all = calls();
    const runs = all.filter((args) => args[0] === "run");
    expect(runs).toHaveLength(2);
    const [broker, sandbox] = runs as [string[], string[]];
    expect(all.find((args) => args[0] === "network" && args[1] === "create")).toEqual([
      "network", "create", "--label", "sand.proxy.sandbox=sbx_1", "--label", "sand.proxy.generation=1", "sand-box-1-g1",
    ]);
    expect(broker).toContain("sand-box-1-g1-docker");
    expect(broker).toContain("/run/docker.sock:/var/run/docker.sock");
    // The socket volume of the broker (slice 3c), made before the broker, with its own label.
    expect(all.find((args) => args[0] === "volume" && args[1] === "create" && args.includes("sand-socket-sbx_1-g1"))).toEqual([
      "volume", "create", "--label", "sand.socket.sandbox=sbx_1", "--label", "sand.proxy.generation=1", "sand-socket-sbx_1-g1",
    ]);
    expect(broker).toContain("sand-socket-sbx_1-g1:/sand-socket");
    expect(broker).toContain("SAND_BROKER_SOCKET_PATHS=/run/docker.sock");
    // The sandbox: on the network, with the alias that may use the broker, DOCKER_HOST, and no engine socket.
    const pairs = (flag: string) => sandbox.flatMap((arg, i) => (arg === flag ? [sandbox[i + 1]!] : []));
    expect(pairs("--network")).toEqual(["sand-box-1-g1"]);
    expect(pairs("--network-alias")).toEqual([SANDBOX_ALIAS]);
    expect(pairs("--env")).toContain(`DOCKER_HOST=${BROKER_HOST}`);
    expect(sandbox.join(" ")).not.toContain("docker.sock");
    expect(brokerOf(Object.fromEntries(pairs("--label").map((label) => [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)])))?.container).toBe(
      "sand-box-1-g1-docker",
    );
  });

  test.skipIf(process.platform === "win32")("an image of an older recipe or not of sand: no broker, no network, no DOCKER_HOST", async () => {
    const { backend, calls } = fakeDocker("");
    await backend.create({ sandboxId: "sbx_2", generation: 1, spec: { name: "plain", backend: "docker", image: "alpine:latest" } });
    const runs = calls().filter((args) => args[0] === "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.join(" ")).not.toContain("DOCKER_HOST");
    expect(runs[0]).not.toContain("--network");
    expect(calls().some((args) => args[0] === "network")).toBe(false);
  });

  test.skipIf(process.platform === "win32")("the delete removes the containers, networks and volumes of the agent by label", async () => {
    const { backend, calls } = fakeDocker("17");
    await backend.remove({ backend: "docker", ref: "gone", generation: 1 }, { keepState: false, sandboxId: "sbx_3" });
    const filters = calls()
      .filter((args) => args.includes(`label=${LABEL_BROKER}=sbx_3`))
      .map((args) => `${args[0]} ${args[1]}`);
    expect(filters).toEqual(["ps --all", "network ls", "volume ls"]);
    // The socket volumes of the broker go too.
    expect(calls().some((args) => args[0] === "volume" && args[1] === "ls" && args.includes("label=sand.socket.sandbox=sbx_3"))).toBe(true);
    // The BuildKit builder and its cache volume (the label sand.builder), before the network of the placement.
    const builder = calls().map((args, index) => ({ args, index })).filter(({ args }) => args.includes("label=sand.builder=sbx_3"));
    expect(builder.map(({ args }) => `${args[0]} ${args[1]}`)).toEqual(["ps --all", "volume ls"]);
    const networkRemoval = calls().findIndex((args) => args[0] === "network" && args[1] === "ls" && args.includes("label=sand.proxy.sandbox=sbx_3"));
    expect(builder[0]!.index).toBeLessThan(networkRemoval);
  });

  test.skipIf(process.platform === "win32")("a move of the placement removes the builder, not its cache volume", async () => {
    const { backend, calls } = fakeDocker("17");
    await backend.remove({ backend: "docker", ref: "gone", generation: 1 }, { keepState: true, sandboxId: "sbx_4" });
    const builder = calls().filter((args) => args.includes("label=sand.builder=sbx_4"));
    expect(builder.map((args) => `${args[0]} ${args[1]}`)).toEqual(["ps --all"]);
  });

  test.skipIf(process.platform === "win32")("the create writes the proxy of the builds in the Docker config of the sandbox", async () => {
    const { backend, calls } = fakeDocker("17");
    await backend.create({ sandboxId: "sbx_5", generation: 1, spec: { name: "box", backend: "docker", image: "sand-base:17" } });
    const exec = calls().filter((args) => args[0] === "exec" && args.includes(BUILD_PROXY_SCRIPT));
    expect(exec).toEqual([["exec", "--interactive", "0123456789abcdef", "sh", "-c", BUILD_PROXY_SCRIPT]]);
  });
});

describe("docker backend: the proxy of the builds", () => {
  test("buildProxies: the proxy by its IP on the sandbox network (a step has no engine DNS); no proxy: null", () => {
    const env = { HTTP_PROXY: "http://sand-proxy:3128", HTTPS_PROXY: "http://sand-proxy:3128", NO_PROXY: "localhost,sand-proxy" };
    expect(buildProxies(env, "172.18.0.2")).toEqual({ httpProxy: "http://172.18.0.2:3128", httpsProxy: "http://172.18.0.2:3128", noProxy: "localhost,sand-proxy" });
    expect(buildProxies(env, "fd00::2")!.httpProxy).toBe("http://[fd00::2]:3128");
    expect(buildProxies(env, null)!.httpProxy).toBe("http://sand-proxy:3128");
    // Only the host sand-proxy changes.
    expect(buildProxies({ HTTP_PROXY: "http://sand-proxy.example:3128" }, "172.18.0.2")!.httpProxy).toBe("http://sand-proxy.example:3128");
    expect(buildProxies({}, "172.18.0.2")).toBeNull();
  });

  const hasJq = spawnSync("jq", ["--version"]).status === 0 && spawnSync("sh", ["-c", "true"]).status === 0;
  const run = (config: string, input: string): string | null => {
    const home = mkdtempSync(join(dir, "config-"));
    if (config) writeFileSync(join(home, "config.json"), config);
    const result = spawnSync("sh", ["-c", BUILD_PROXY_SCRIPT], { input, env: { ...process.env, DOCKER_CONFIG: home } });
    expect(result.status).toBe(0);
    try {
      return readFileSync(join(home, "config.json"), "utf8");
    } catch {
      return null;
    }
  };
  const proxies = { httpProxy: "http://sand-proxy:3128", httpsProxy: "http://sand-proxy:3128", noProxy: "localhost,sand-docker" };

  // The jq program alone: one process for each case. The whole script (sh, cat, mkdir, jq, mv: some seconds on Windows
  // with a busy computer) runs in the two tests that need the shell part.
  const filter = (config: string, input: string): unknown => {
    const result = spawnSync("jq", ["-c", "--argjson", "p", input, BUILD_PROXY_FILTER], { input: config });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout.toString());
  };

  test.skipIf(!hasJq)("proxies.default is set, the other keys stay; null removes it and an empty proxies key", () => {
    expect(filter('{"auths":{"ghcr.io":{}},"proxies":{"other":{"httpProxy":"x"}}}', JSON.stringify(proxies))).toEqual({
      auths: { "ghcr.io": {} },
      proxies: { other: { httpProxy: "x" }, default: proxies },
    });
    expect(filter(`{"auths":{},"proxies":{"default":${JSON.stringify(proxies)}}}`, "null")).toEqual({ auths: {} });
  });

  test.skipIf(!hasJq)("with no config.json, the script makes one with proxies.default", () => {
    expect(JSON.parse(run("", JSON.stringify(proxies))!)).toEqual({ proxies: { default: proxies } });
  });

  test.skipIf(!hasJq)("a config.json that is not JSON stays as it is", () => {
    expect(run("not json", JSON.stringify(proxies))).toBe("not json");
  });
});
