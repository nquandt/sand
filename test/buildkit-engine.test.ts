// BuildKit in a sandbox with a real engine (docs/docker-design.md, "BuildKit in a sandbox"; docs/ci.md, the job
// `buildkit`). The Docker broker runs as a process in front of the engine of the machine, as on the Docker host of a
// cloud sandbox, and the docker CLI talks to it as the sandbox does: the builder `sand` of /etc/sand-env, a
// BuildKit build, Compose, the egress of the steps through the egress proxy of Sand (src/proxy/proxy.ts) on an
// internal network (the Docker backend with an egress that is not open), the refusals, and a second sandbox.
//
// It needs a Linux engine, the docker CLI with the buildx plugin in /usr/local/lib/docker/cli-plugins (as in the
// base image) and the Compose plugin, and SAND_TEST_BUILDKIT=1 (it pulls images and builds). It pulls no image from
// Docker Hub: the pinned images come from one public GHCR package by the same digests. CI runs it in the job `buildkit` on a
// GitHub-hosted runner. Each wait is on a signal (a log line, the end of a command), not on a time.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokerSettings, buildProxies } from "../src/backends/docker.ts";
import { BUILDKIT_DIGEST, BUILDKIT_LOCAL_IMAGE, BUILDKIT_REPOSITORY, builderName, LABEL_BUILDER } from "../src/docker-broker/builder.ts";
import { connectHalfOpen, type HalfOpenSocket, listenHalfOpen } from "../src/docker-broker/half-open.ts";
import { serveTunnel } from "../src/docker-host/tunnel.ts";
import { fakeDialer } from "./fake-tunnel.ts";

/**
 * The registry of the pinned images: one public GHCR package with a tag for each image, by the same digests as Docker
 * Hub (.github/workflows/test-images.yml copies them). A slow Docker Hub failed the job (a pull of the engine timed
 * out), and then mirror.gcr.io answered "429 Too Many Requests".
 */
const REGISTRY = "ghcr.io";
const IMAGES = `${REGISTRY}/${process.env.SAND_TEST_IMAGES_OWNER ?? "nquandt"}/sand-test-images`;
/** A host that the proxy of sandbox A reads (a rule): the pulls of buildkitd go there. */
const MITM_HOST = REGISTRY;
const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const enabled = process.env.SAND_TEST_BUILDKIT === "1" && process.platform === "linux";
const root = join(import.meta.dir, "..");

/** The images of the test, by digest (alpine 3.22, and oven/bun 1.4.5 alpine for the egress proxy). */
const ALPINE = `${IMAGES}:alpine-3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f`;
const BUN = `${IMAGES}:bun-1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b`;
/** A `# syntax=` frontend, by digest (docker/dockerfile 1.29.0). */
const FRONTEND = `${IMAGES}:dockerfile-1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183`;
/**
 * The builder image of the brokers (SAND_BROKER_BUILDKIT_IMAGE, as the mirror of a deployment): BUILDKIT_IMAGE on the
 * mirror, the same digest.
 */
const BUILDKIT_MIRROR = `${IMAGES}@${BUILDKIT_DIGEST}`;
/** A builder image that no registry has (a `.invalid` registry: no name lookup succeeds): the builder cannot run. */
const MISSING_IMAGE = `registry.invalid/${BUILDKIT_REPOSITORY}@sha256:${"0".repeat(64)}`;
/**
 * The archive of the preloaded builder image, as the base image has it (the CI step builds the stage buildkit-image of
 * images/base/Dockerfile). Required in CI.
 */
const ARCHIVE = process.env.SAND_TEST_BUILDKIT_ARCHIVE ?? "";
/**
 * The delay of the start of the builder container of sandbox E (a slow engine in front of the engine): longer than the
 * 20 s of the connect of gRPC and the 20 s of `buildx inspect --bootstrap` together, as a new Docker host on Azure can
 * take. A delay of the fake engine, not a wait of the test.
 */
const SLOW_START_MS = 45_000;
/**
 * The start of the Docker host of sandbox F (a new Azure Docker host): the tunnel of the sandbox reaches the broker only
 * this long after its first connection. Longer than the 20 s of the connect of gRPC and the 20 s of the bootstrap of
 * buildx together. A delay of the fake Docker host, not a wait of the test.
 */
const HOST_START_MS = 50_000;
/**
 * The egress allow list of sandbox A: the registry (its tokens and manifests), the blob host of GHCR (the registry
 * sends each blob there), and the Alpine packages.
 */
const ALLOW_HOSTS = [REGISTRY, "pkg-containers.githubusercontent.com", "dl-cdn.alpinelinux.org"];

interface Result {
  code: number;
  out: string;
  err: string;
}

/** A command with the environment `env` (and PATH), its output. */
async function run(args: string[], env: Record<string, string> = {}, cwd?: string, stdin?: string): Promise<Result> {
  const child = Bun.spawn(args, {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
    cwd,
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

/** The engine itself (not through a broker). */
const engine = (args: string[]) => run(["docker", ...args], { HOME: process.env.HOME ?? "/tmp" });

/** Read a stream until a line has `text`, and give that line; the stream stays open. Rejects when the stream ends first. */
async function waitForLine(stream: ReadableStream<Uint8Array>, text: string, what: string): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`${what} ended before "${text}": ${seen.slice(-2000)}`);
    seen += decoder.decode(value, { stream: true });
    const line = seen.split("\n").find((item, index, all) => item.includes(text) && index < all.length - 1);
    if (line !== undefined) {
      reader.releaseLock();
      return line;
    }
  }
}

describe.skipIf(!enabled)("BuildKit in a sandbox, with a real engine (SAND_TEST_BUILDKIT=1)", () => {
  const id = `bk${Date.now().toString(36)}`;
  const sandboxA = `${id}a`;
  const sandboxB = `${id}b`;
  /** Sandbox C: a builder image that cannot be pulled. Sandbox D: the preloaded builder image. Both on network B. */
  const sandboxC = `${id}c`;
  const sandboxD = `${id}d`;
  /** Sandbox E: a slow start of the builder (an engine in front of the engine delays it), on network B. */
  const sandboxE = `${id}e`;
  /**
   * Sandbox F: a slow start of the Docker host (a new Azure Docker host). Its docker CLI talks to the tunnel client of
   * the sandbox (src/docker-host/tunnel.ts, with the held dial), and the tunnel reaches the broker of F only
   * HOST_START_MS after its first connection.
   */
  const sandboxF = `${id}f`;
  let tunnelF: ReturnType<typeof serveTunnel> | null = null;
  /** The starts of the Docker host of sandbox F, and the lines of its tunnel. */
  let hostStarts = 0;
  const tunnelLines: string[] = [];
  /** The slow engine of sandbox E, and the starts of the builder that it delayed. */
  let slowEngine: Bun.SocketListener<HalfOpenSocket> | null = null;
  let slowStarts = 0;
  const networkA = `sand-${id}-a`;
  const networkB = `sand-${id}-b`;
  const proxyName = `sand-${id}-proxy`;
  let dir = "";
  let proxyCa = "";
  const brokers: Bun.Subprocess[] = [];
  /** The address of the local registry of each broker (its start line). */
  const registries: Record<string, string> = {};
  type Key = "a" | "b" | "c" | "d" | "e" | "f";
  /** The environment of the docker CLI of each sandbox: its HOME (with ~/.docker) and DOCKER_HOST. */
  const client: Record<Key, Record<string, string>> = { a: {}, b: {}, c: {}, d: {}, e: {}, f: {} };
  const docker = (sandbox: Key, args: string[], cwd?: string, extra: Record<string, string> = {}) =>
    run(["docker", ...args], { ...client[sandbox], ...extra }, cwd);

  /**
   * Start a broker process for a sandbox (the settings of the Docker backend); wait for its line. It listens on TCP, as
   * the broker of a sandbox does (DOCKER_HOST=tcp://sand-docker:2375, or the tunnel on Azure): a Unix socket listener
   * of Bun closes a connection at the half-close of the client (src/docker-broker/half-open.ts), so `docker exec -i`
   * with no more input would lose its output there.
   */
  async function startBroker(sandbox: string, network: string, env: Record<string, string>, closed: boolean, ca?: string, more: Record<string, string> = {}): Promise<string> {
    const child = Bun.spawn(["bun", join(root, "src/docker-broker/broker.ts")], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        SAND_BROKER_SANDBOX: sandbox,
        SAND_BROKER_NETWORK: network,
        SAND_BROKER_LISTEN: "127.0.0.1:0",
        SAND_BROKER_ENV: JSON.stringify(env),
        SAND_BROKER_EGRESS: closed ? "closed" : "open",
        SAND_BROKER_CPUS: "2",
        SAND_BROKER_MEMORY_MB: "2048",
        // The local registry of the sandbox on the gateway of its network, as on the Azure Docker host (a free port:
        // sandboxes B, C and D share network B).
        SAND_BROKER_REGISTRY_LISTEN: "gateway:0",
        SAND_BROKER_REGISTRY_CACHE: join(dir, `registry-${sandbox}`),
        ...(ca ? { SAND_BROKER_BUILDKIT_CA: ca } : {}),
        ...more,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    brokers.push(child);
    const line = await waitForLine(child.stdout, `sand-docker-broker: sandbox ${sandbox}`, `the broker of ${sandbox}`);
    const port = /\(port (\d+)\)/.exec(line)?.[1];
    expect(port, line).toBeDefined();
    const registry = /; local registry (\S+)/.exec(line)?.[1];
    expect(registry, line).toBeDefined();
    registries[sandbox] = registry!;
    return `tcp://127.0.0.1:${port}`;
  }

  /**
   * An engine in front of the engine of the machine (TCP, for the broker of sandbox E): it passes each byte, and delays
   * the start of the builder container of sandbox E by SLOW_START_MS, as a slow Docker host does.
   */
  function startSlowEngine(): string {
    const start = new RegExp(`^POST (/v[\\d.]+)?/containers/${builderName(sandboxE)}/start[ ?]`, "m");
    slowEngine = listenHalfOpen({ hostname: "127.0.0.1", port: 0 }, (client) => {
      const upstream = connectHalfOpen({ unix: "/var/run/docker.sock" });
      // The bytes of the client in order: a delayed start holds the bytes after it too.
      let queue = Promise.resolve();
      client.on("data", (chunk: Buffer) => {
        const data = Buffer.from(chunk);
        queue = queue.then(async () => {
          if (start.test(data.toString("latin1"))) {
            slowStarts += 1;
            await new Promise((resolve) => setTimeout(resolve, SLOW_START_MS));
          }
          if (!upstream.destroyed) upstream.write(data);
        });
      });
      client.on("end", () => void queue.then(() => upstream.end()));
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    });
    return `tcp://127.0.0.1:${(slowEngine as { port?: number }).port}`;
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sand-buildkit-"));
    // Sandbox A: an internal network (an egress that is not open); the egress proxy of Sand is its only way out, in
    // the mode allow-list. Sandbox B: an open network, no proxy.
    expect((await engine(["network", "create", "--internal", "--label", "sand.test=buildkit", networkA])).code).toBe(0);
    expect((await engine(["network", "create", "--label", "sand.test=buildkit", networkB])).code).toBe(0);

    // The egress proxy (src/proxy/proxy.ts) in a Bun container, as the Docker backend runs it: on the default network
    // for its own requests, and on the network of the sandbox with the alias sand-proxy. It makes its authority with
    // openssl (the base image has it; this image gets it first).
    const proxyDir = join(dir, "proxy");
    mkdirSync(proxyDir);
    // A rule on the mirror (a harmless header): the proxy reads its HTTPS requests with its authority, as it does for a
    // host with credentials (a package feed). The pulls of buildkitd go there: they work only if the builder trusts the
    // authority of the sandbox (SAND_BROKER_BUILDKIT_CA).
    const rules = [{ host: MITM_HOST, scheme: "https", headers: { "x-sand-test": "buildkit" } }];
    writeFileSync(join(proxyDir, "rules.json"), JSON.stringify({ forwardHeaders: { host: "x-sand-forward-host", target: "x-sand-forward-target" }, rules }));
    const created = await engine([
      "create", "--name", proxyName, "--label", "sand.test=buildkit", "--network", "bridge",
      "-v", `${join(root, "src/proxy/proxy.ts")}:/app/proxy.ts:ro`, "-v", `${proxyDir}:/proxy`,
      "-e", "SAND_PROXY_DIR=/proxy", "-e", `SAND_PROXY_EGRESS=${JSON.stringify({ mode: "allow-list", allowHosts: ALLOW_HOSTS })}`,
      "--entrypoint", "sh", BUN, "-c", "apk add --no-cache openssl >/dev/null && exec bun /app/proxy.ts",
    ]);
    expect(created.code, created.err).toBe(0);
    expect((await engine(["network", "connect", "--alias", "sand-proxy", networkA, proxyName])).code).toBe(0);
    expect((await engine(["start", proxyName])).code).toBe(0);
    const logs = Bun.spawn(["docker", "logs", "--follow", proxyName], { stdout: "pipe", stderr: "pipe" });
    try {
      await waitForLine(logs.stdout, "sand-proxy: listening", "the egress proxy");
    } finally {
      logs.kill();
    }

    // The brokers, with the proxy variables of the Docker backend (brokerSettings) for sandbox A.
    const settingsA = brokerSettings(sandboxA, 1, {}, { mode: "allow-list", allowHosts: ALLOW_HOSTS }, true);
    // The authority of the proxy, as the Docker backend gives it to the broker (brokerRunArgs).
    const authority = await engine(["exec", proxyName, "cat", "/proxy/ca.crt"]);
    expect(authority.out).toContain("BEGIN CERTIFICATE");
    proxyCa = `${authority.out}\n`;
    const mirror = { SAND_BROKER_BUILDKIT_IMAGE: BUILDKIT_MIRROR };
    const hostA = await startBroker(sandboxA, networkA, settingsA.env, true, proxyCa, mirror);
    const hostB = await startBroker(sandboxB, networkB, {}, false, undefined, mirror);
    const hostC = await startBroker(sandboxC, networkB, {}, false, undefined, { SAND_BROKER_BUILDKIT_IMAGE: MISSING_IMAGE });
    // The mirror setting too: all brokers of one engine have the same builder image (as on a Docker host), so the image
    // that the other sandboxes pulled from the mirror is the builder's for D as well, and D's list leaves it out.
    const hostD = await startBroker(sandboxD, networkB, {}, false, undefined, { ...mirror, SAND_BROKER_BUILDKIT_ARCHIVE: ARCHIVE });
    // Sandbox E: the broker reaches the engine through the slow engine (TCP: the broker does not read the AppArmor
    // restriction of the host then, so it gets the profile that the broker of a Unix socket picks).
    const restricted = existsSync(USERNS_RESTRICTION) && readFileSync(USERNS_RESTRICTION, "utf8").trim() === "1";
    const hostE = await startBroker(sandboxE, networkB, {}, false, undefined, {
      ...mirror,
      SAND_BROKER_ENGINE: startSlowEngine(),
      SAND_BROKER_BUILDKIT_APPARMOR: restricted ? "sand-builder" : "unconfined",
    });
    // Sandbox F: the tunnel of the sandbox with the held dial, as the base image runs it (sand-docker-tunnel), in front of
    // the broker of F. Its Docker host starts at the first connection and runs HOST_START_MS later.
    const brokerF = Number(new URL((await startBroker(sandboxF, networkB, {}, false, undefined, mirror)).replace(/^tcp:/, "http:")).port);
    let hostUp: Promise<void> | null = null;
    const hostOfF = () =>
      (hostUp ??= new Promise<void>((resolve) => {
        hostStarts += 1;
        setTimeout(resolve, HOST_START_MS);
      }));
    tunnelF = serveTunnel({ host: "127.0.0.1", port: 0, dialer: fakeDialer(() => brokerF, hostOfF, true), log: (line) => tunnelLines.push(line), heldDial: {} });
    const hostF = `tcp://127.0.0.1:${tunnelF.port}`;
    // The engine has no preloaded image yet: sandbox D loads it from the archive.
    await engine(["rmi", BUILDKIT_LOCAL_IMAGE]);
    // The IP of the proxy on the network of sandbox A, as the Docker backend reads it (networkAddress).
    const proxyIp = (await engine(["inspect", "--format", `{{(index .NetworkSettings.Networks "${networkA}").IPAddress}}`, proxyName])).out;
    expect(proxyIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    for (const [key, host, env] of [["a", hostA, settingsA.env], ["b", hostB, {}], ["c", hostC, {}], ["d", hostD, {}], ["e", hostE, {}], ["f", hostF, {}]] as [Key, string, Record<string, string>][]) {
      const home = join(dir, `home-${key}`);
      mkdirSync(join(home, ".docker"), { recursive: true });
      // ~/.docker/config.json as the Docker backend writes it (installBuildProxy): the proxy of the builds.
      const proxy = buildProxies(env, proxyIp);
      writeFileSync(join(home, ".docker", "config.json"), JSON.stringify(proxy ? { proxies: { default: proxy } } : {}));
      client[key] = { HOME: home, DOCKER_HOST: host };
    }

    // The files of the builds.
    const files: Record<string, string> = {
      "features/Dockerfile": [
        `FROM ${ALPINE} AS base`,
        "RUN --mount=type=cache,target=/cache echo cached > /cache/x && cp /cache/x /from-cache",
        "RUN <<EOF",
        "echo heredoc > /heredoc",
        "EOF",
        "FROM base AS second",
        "COPY --link file.txt /file.txt",
        `FROM ${ALPINE}`,
        "COPY --from=second /heredoc /file.txt /from-cache /out/",
        'CMD ["cat", "/out/heredoc", "/out/file.txt", "/out/from-cache"]',
        "",
      ].join("\n"),
      "features/file.txt": "copied-with-link\n",
      "compose/base/Dockerfile": `FROM ${ALPINE}\nRUN echo from-base > /base\n`,
      // FROM the image of the service base, built in this sandbox: the named context of Compose ("service:base").
      "compose/app/Dockerfile": `FROM bk-base-${id}\nRUN cat /base > /app\n`,
      "compose/compose.yaml": [
        "services:",
        "  base:",
        "    build: ./base",
        `    image: bk-base-${id}`,
        "    command: sleep 300",
        "  app:",
        "    build:",
        "      context: ./app",
        "      additional_contexts:",
        `        bk-base-${id}: service:base`,
        `    image: bk-app-${id}`,
        "    command: sleep 300",
        "",
      ].join("\n"),
      // The same Dockerfile with no named context: the local registry of the sandbox serves the image of the service.
      "local-from/Dockerfile": `FROM bk-base-${id}\nRUN cat /base\n`,
      // FROM an image built by an earlier plain docker build, FROM a pulled image tagged in the sandbox, FROM a local
      // tag that shadows a Docker Hub name (busybox:1.36 has no /base), and FROM the image of sandbox A in sandbox B.
      "local-base/Dockerfile": `FROM ${ALPINE}\nRUN echo local-base > /base\n`,
      "local-app/Dockerfile": `FROM bk-mybase-${id}\nRUN cat /base > /app\nCMD ["cat", "/app"]\n`,
      "local-pulled/Dockerfile": `FROM bk-mybase2-${id}\nRUN cat /etc/alpine-release > /release\nCMD ["cat", "/release"]\n`,
      "local-shadow/Dockerfile": `FROM busybox:1.36\nRUN cat /base > /shadow\nCMD ["cat", "/shadow"]\n`,
      "local-other/Dockerfile": `FROM bk-mybase-${id}\nRUN true\n`,
      // A step of sandbox B asks the local registry of sandbox A: refused (only the builder of A).
      "local-reach/Dockerfile": [
        `FROM ${ALPINE}`,
        "ARG REGISTRY",
        `RUN if wget -q -T 10 -O /out "http://$REGISTRY/v2/library/bk-mybase-${id}/manifests/latest" 2>/err; then echo "served: $(cat /out)"; else echo "refused: $(cat /err)"; fi`,
        "",
      ].join("\n"),
      "egress-allowed/Dockerfile": `FROM ${ALPINE}\nRUN apk add --no-cache curl >/dev/null && curl --version | head -1\n`,
      "egress-refused/Dockerfile": `FROM ${ALPINE}\nRUN wget -q -T 20 -O- http://example.com/\n`,
      "egress-direct/Dockerfile": `FROM ${ALPINE}\nRUN env -u http_proxy -u HTTP_PROXY -u https_proxy -u HTTPS_PROXY wget -q -T 20 -O- http://93.184.215.14/\n`,
      "insecure/Dockerfile": `FROM ${ALPINE}\nRUN --security=insecure true\n`,
      "plain/Dockerfile": `FROM ${ALPINE}\nRUN echo plain > /plain\n`,
      // A frontend of a registry (# syntax=), and a step with no network: BuildKit runs both in a new network namespace,
      // which has only its loopback device. The result goes to a folder (--output type=local).
      "no-network/Dockerfile": [
        `# syntax=${FRONTEND}`,
        `FROM ${ALPINE} AS base`,
        "RUN apk add --no-cache curl >/dev/null",
        "RUN --network=none sh -c 'grep -c : /proc/net/dev > /devices; if curl -fsS -o /dev/null --max-time 10 https://registry-1.docker.io/v2/ 2>/curl; then echo network; else echo no-network; fi > /result'",
        "FROM scratch",
        "COPY --from=base /devices /result /curl /",
        "",
      ].join("\n"),
      // A step to a host that the proxy reads (MITM_HOST): it trusts the authority of the sandbox only with the secret
      // sand-ca (the CA bundle of the sandbox), the line of docs/docker-design.md ("The certificate authority in a step").
      "ca-step/Dockerfile": [
        `FROM ${ALPINE}`,
        "RUN apk add --no-cache curl >/dev/null",
        "RUN --mount=type=secret,id=sand-ca \\",
        "    if [ -f /run/secrets/sand-ca ]; then export SSL_CERT_FILE=/run/secrets/sand-ca NODE_EXTRA_CA_CERTS=/run/secrets/sand-ca; fi; \\",
        `    curl -fsS -o /dev/null "https://${MITM_HOST}/token?scope=repository:${IMAGES.slice(REGISTRY.length + 1)}:pull" && echo ca-step-ok`,
        "",
      ].join("\n"),
    };
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(join(dir, path, ".."), { recursive: true });
      writeFileSync(join(dir, path), body);
    }
  }, 300_000);

  afterAll(async () => {
    await docker("a", ["compose", "-p", "bk", "down", "-t", "1"], join(dir, "compose"));
    for (const child of brokers) child.kill();
    await Promise.all(brokers.map((child) => child.exited));
    slowEngine?.stop(true);
    tunnelF?.stop(true);
    for (const sandbox of [sandboxA, sandboxB, sandboxC, sandboxD, sandboxE, sandboxF]) {
      const all = [
        ...(await engine(["ps", "-aq", "--filter", `label=sand.broker=${sandbox}`])).out.split(/\s+/),
        ...(await engine(["ps", "-aq", "--filter", `label=${LABEL_BUILDER}=${sandbox}`])).out.split(/\s+/),
      ].filter(Boolean);
      if (all.length > 0) await engine(["rm", "-f", ...new Set(all)]);
      const images = (await engine(["images", "-q", "--filter", `reference=sand.invalid/${sandbox}/*`])).out.split(/\s+/).filter(Boolean);
      if (images.length > 0) await engine(["rmi", "-f", ...new Set(images)]);
      const volumes = (await engine(["volume", "ls", "-q", "--filter", `label=${LABEL_BUILDER}=${sandbox}`])).out.split(/\s+/).filter(Boolean);
      if (volumes.length > 0) await engine(["volume", "rm", "-f", ...volumes]);
    }
    await engine(["rmi", BUILDKIT_LOCAL_IMAGE]);
    await engine(["rm", "-f", proxyName]);
    await engine(["network", "rm", networkA, networkB]);
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test("/etc/sand-env makes the builder sand and uses it: no output, and no connection to the builder", async () => {
    const env = await run(["sh", "-c", `. ${join(root, "images/base/sand-env")}`], client.a);
    expect(env).toEqual({ code: 0, out: "", err: "" });
    // The shell gets BUILDX_BUILDER=sand: `docker build` (the Docker CLI hands it to buildx) uses the builder named by
    // BUILDX_BUILDER, else the builder of the Docker context ("default"), not the global builder of `buildx use`.
    for (const key of ["a", "b", "c", "d", "e", "f"] as const) {
      const shell = await run(["sh", "-c", `. ${join(root, "images/base/sand-env")} && printf %s "$BUILDX_BUILDER"`], client[key]);
      expect(shell).toEqual({ code: 0, out: "sand", err: "" });
      client[key].BUILDX_BUILDER = shell.out;
    }
    const instance = join(client.a.HOME!, ".docker", "buildx", "instances", "sand");
    expect(existsSync(instance)).toBe(true);
    expect(readFileSync(instance, "utf8")).toContain("docker-container://sand-builder");
    // The create did not reach the builder: the broker makes the builder at the first request for it.
    expect((await engine(["container", "inspect", builderName(sandboxA)])).code).not.toBe(0);
  }, 60_000);

  test("docker build: a cache mount, a heredoc, COPY --link and stages; docker images shows the short name; docker run", async () => {
    const built = await docker("a", ["build", "--progress", "plain", "-t", `bk-features-${id}`, "."], join(dir, "features"));
    expect(built.code, built.err).toBe(0);
    // The builder of the sandbox did the build (the buildx builder sand), not the BuildKit of the engine.
    expect(built.err).toContain('building with "sand" instance using remote driver');
    const images = await docker("a", ["images", "--format", "{{.Repository}}:{{.Tag}}"]);
    expect(images.out.split("\n")).toContain(`bk-features-${id}:latest`);
    // The image of the builder is Sand's (the mirror of BUILDKIT_IMAGE): the engine has it, the image list of the
    // sandbox does not (other images of the repository, as moby/buildkit:buildx-stable-1 of the runner, can be there).
    const builderId = (await engine(["image", "inspect", "--format", "{{.Id}}", BUILDKIT_MIRROR])).out;
    expect(builderId).toMatch(/^sha256:[0-9a-f]{64}$/);
    const listed = (await docker("a", ["images", "--all", "--digests", "--no-trunc", "--format", "{{.Repository}} {{.Digest}} {{.ID}}"])).out;
    expect(listed).not.toContain(builderId);
    expect(listed).not.toContain(BUILDKIT_DIGEST);
    const ran = await docker("a", ["run", "--rm", `bk-features-${id}`]);
    expect(ran.out, ran.err).toBe("heredoc\ncopied-with-link\ncached");
    // In the engine, the image is in the namespace of the sandbox.
    expect((await engine(["image", "inspect", `sand.invalid/${sandboxA}/bk-features-${id}:latest`])).code).toBe(0);
  }, 600_000);

  test("the builder container: no privilege, no added capability, the sandbox network, the proxy, the limits", async () => {
    const inspected = await engine(["container", "inspect", builderName(sandboxA)]);
    expect(inspected.code, inspected.err).toBe(0);
    const [container] = JSON.parse(inspected.out) as {
      AppArmorProfile: string;
      Config: { Labels: Record<string, string>; Env: string[] };
      HostConfig: { Privileged: boolean; CapAdd: string[] | null; NetworkMode: string; SecurityOpt: string[]; Memory: number; NanoCpus: number };
    }[];
    expect(container!.HostConfig.Privileged).toBe(false);
    expect(container!.HostConfig.CapAdd ?? []).toEqual([]);
    expect(container!.HostConfig.NetworkMode).toBe(networkA);
    expect(container!.HostConfig.SecurityOpt.some((option) => option.startsWith("seccomp="))).toBe(true);
    expect(container!.HostConfig.Memory).toBe(2048 * 1024 * 1024);
    expect(container!.HostConfig.NanoCpus).toBe(2e9);
    expect(container!.Config.Labels[LABEL_BUILDER]).toBe(sandboxA);
    expect(container!.Config.Labels["sand.broker"]).toBeUndefined();
    expect(container!.Config.Env).toContain("HTTPS_PROXY=http://sand-proxy:3128");
    // AppArmor: where the host restricts the user namespaces (Ubuntu 24.04), the profile sand-builder of Sand, which
    // the workflow loads (infra/apparmor/sand-builder); the sysctl stays 1.
    const restricted = existsSync(USERNS_RESTRICTION) && readFileSync(USERNS_RESTRICTION, "utf8").trim() === "1";
    expect(container!.AppArmorProfile).toBe(restricted ? "sand-builder" : "unconfined");
  }, 60_000);

  test("docker compose build and up: two services; one is FROM the other through a named context", async () => {
    const compose = join(dir, "compose");
    const built = await docker("a", ["compose", "-p", "bk", "build"], compose);
    expect(built.code, built.err).toBe(0);
    const up = await docker("a", ["compose", "-p", "bk", "up", "-d", "--wait"], compose);
    expect(up.code, up.err).toBe(0);
    const exec = await docker("a", ["compose", "-p", "bk", "exec", "-T", "app", "cat", "/app"], compose);
    expect(exec.out, `${exec.code} ${exec.err}`).toBe("from-base");
    expect((await docker("a", ["compose", "-p", "bk", "ps", "--format", "{{.Service}}"], compose)).out.split("\n").sort()).toEqual(["app", "base"]);
    // With no named context, FROM the image of the service resolves too: the local registry of the sandbox.
    const local = await docker("a", ["build", "--progress", "plain", "-t", `bk-local-${id}`, "."], join(dir, "local-from"));
    expect(local.code, local.err).toBe(0);
    expect(local.err).toContain("from-base");
  }, 600_000);

  test("FROM an image of the sandbox (the local registry): a build tag, a pulled and tagged image, a tag that shadows Docker Hub", async () => {
    // Two plain builds: the second is FROM the tag of the first.
    const base = await docker("a", ["build", "-t", `bk-mybase-${id}`, "."], join(dir, "local-base"));
    expect(base.code, base.err).toBe(0);
    const app = await docker("a", ["build", "--progress", "plain", "-t", `bk-myapp-${id}`, "."], join(dir, "local-app"));
    console.log(`the build FROM bk-mybase-${id} (sandbox A):\n${app.err.split("\n").filter((line) => /FROM|load metadata|resolve/.test(line)).join("\n")}`);
    expect(app.code, app.err).toBe(0);
    expect((await docker("a", ["run", "--rm", `bk-myapp-${id}`])).out).toBe("local-base");
    // A pulled image, tagged in the sandbox.
    expect((await docker("a", ["pull", ALPINE])).code).toBe(0);
    expect((await docker("a", ["tag", ALPINE, `bk-mybase2-${id}`])).code).toBe(0);
    const pulled = await docker("a", ["build", "-t", `bk-pulled-${id}`, "."], join(dir, "local-pulled"));
    expect(pulled.code, pulled.err).toBe(0);
    expect((await docker("a", ["run", "--rm", `bk-pulled-${id}`])).out).toMatch(/^3\.22\./);
    // A local tag with the name of a Docker Hub image wins over Docker Hub (busybox:1.36 there has no /base).
    expect((await docker("a", ["tag", `bk-mybase-${id}`, "busybox:1.36"])).code).toBe(0);
    const shadow = await docker("a", ["build", "-t", `bk-shadow-${id}`, "."], join(dir, "local-shadow"));
    expect(shadow.code, shadow.err).toBe(0);
    expect((await docker("a", ["run", "--rm", `bk-shadow-${id}`])).out).toBe("local-base");
    // The engine has these names only in the namespace of sandbox A.
    expect((await engine(["image", "inspect", `sand.invalid/${sandboxA}/busybox:1.36`])).code).toBe(0);
    // The builder asks the local registry of its sandbox first (the configuration file that the broker put there).
    const config = await engine(["exec", builderName(sandboxA), "cat", "/etc/sand-buildkitd.toml"]);
    console.log(`the configuration of buildkitd (sandbox A):\n${config.out}`);
    expect(config.out).toContain(`[registry."docker.io"]\n  mirrors = ["${registries[sandboxA]}"]`);
  }, 600_000);

  test("the egress of the steps: the proxy lets out an allowed host, refuses another, and there is no direct way", async () => {
    const allowed = await docker("a", ["build", "--progress", "plain", "."], join(dir, "egress-allowed"));
    expect(allowed.code, allowed.err).toBe(0);
    expect(allowed.err).toContain("curl ");
    const refused = await docker("a", ["build", "--progress", "plain", "."], join(dir, "egress-refused"));
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("403");
    const direct = await docker("a", ["build", "--progress", "plain", "."], join(dir, "egress-direct"));
    expect(direct.code).not.toBe(0);
  }, 600_000);

  test("the authority of the sandbox: buildkitd trusts it for its pulls; a step trusts it with the secret sand-ca", async () => {
    // The pulls of the builds above went to MITM_HOST through the proxy: buildkitd trusted the authority.
    const file = await engine(["exec", builderName(sandboxA), "cat", "/etc/ssl/certs/sand-ca.crt"]);
    expect(file.out).toBe(proxyCa.trim());
    // A step with no secret: the proxy's certificate is not trusted.
    const plain = await docker("a", ["build", "--progress", "plain", "."], join(dir, "ca-step"));
    expect(plain.code).not.toBe(0);
    expect(plain.err).toMatch(/certificate/i);
    // With the secret: the CA bundle of the sandbox (the system list with the authority, as the Docker backend makes it).
    const bundle = join(dir, "ca-bundle.crt");
    writeFileSync(bundle, `${readFileSync("/etc/ssl/certs/ca-certificates.crt", "utf8")}\n${proxyCa}`);
    const trusted = await docker("a", ["build", "--progress", "plain", "--secret", `id=sand-ca,src=${bundle}`, "."], join(dir, "ca-step"));
    expect(trusted.code, trusted.err).toBe(0);
    expect(trusted.err).toContain("ca-step-ok");
  }, 600_000);

  test("refused: an insecure step, the host network, a privileged builder, the BuildKit and the classic host network of the engine", async () => {
    const insecure = await docker("a", ["build", "--allow", "security.insecure", "."], join(dir, "insecure"));
    expect(insecure.code).not.toBe(0);
    expect(insecure.err).toContain("security.insecure");
    const host = await docker("a", ["build", "--network", "host", "."], join(dir, "plain"));
    expect(host.code).not.toBe(0);
    expect(host.err).toContain("network.host");
    // A buildx builder of the driver docker-container needs a privileged container: refused by the broker.
    expect((await docker("a", ["buildx", "create", "--name", "own", "--driver", "docker-container"])).code).toBe(0);
    const own = await docker("a", ["buildx", "inspect", "--bootstrap", "own"]);
    expect(own.code).not.toBe(0);
    expect(own.err).toContain("sand: privileged containers are not allowed");
    await docker("a", ["buildx", "rm", "own"]);
    // The BuildKit of the engine (the builder "default", the driver docker): refused, with a hint to the builder sand.
    const engineBuildKit = await docker("a", ["buildx", "build", "--builder", "default", "."], join(dir, "plain"));
    expect(engineBuildKit.code).not.toBe(0);
    expect(engineBuildKit.err).toMatch(/sand: the BuildKit of the engine|use the builder "sand"/);
    // The classic builder with the host network.
    const classic = await docker("a", ["build", "--network", "host", "."], join(dir, "plain"), { DOCKER_BUILDKIT: "0" });
    expect(classic.code).not.toBe(0);
    expect(classic.err.toLowerCase()).toContain("network");
    const privileged = await docker("a", ["run", "--rm", "--privileged", ALPINE, "true"]);
    expect(privileged.err).toContain("sand: privileged containers are not allowed");
  }, 600_000);

  test("another sandbox: its own builder; the builder and the images of sandbox A are out of reach", async () => {
    for (const args of [["container", "inspect", builderName(sandboxA)], ["exec", builderName(sandboxA), "buildctl", "dial-stdio"], ["logs", builderName(sandboxA)]]) {
      const result = await docker("b", args);
      expect(result.code).not.toBe(0);
      expect(result.err.toLowerCase()).toContain("no such");
    }
    expect((await docker("b", ["image", "inspect", `bk-features-${id}`])).code).not.toBe(0);
    const built = await docker("b", ["build", "-t", `bk-plain-${id}`, "."], join(dir, "plain"));
    expect(built.code, built.err).toBe(0);
    const ids = await Promise.all([sandboxA, sandboxB].map(async (sandbox) => (await engine(["container", "inspect", "--format", "{{.Id}}", builderName(sandbox)])).out));
    expect(ids[0]).not.toBe("");
    expect(ids[1]).not.toBe("");
    expect(ids[0]).not.toBe(ids[1]);
    // Sandbox A does not see the image of sandbox B.
    expect((await docker("a", ["image", "inspect", `bk-plain-${id}`])).code).not.toBe(0);
  }, 600_000);

  test("another sandbox: FROM an image of sandbox A does not resolve, and the local registry of A refuses it", async () => {
    // The local registry of B does not have the name; the builder goes on to Docker Hub, which does not have it either.
    const other = await docker("b", ["build", "--progress", "plain", "."], join(dir, "local-other"));
    console.log(`the build FROM bk-mybase-${id} in sandbox B:\n${other.err.split("\n").slice(-6).join("\n")}`);
    expect(other.code).not.toBe(0);
    expect(other.err).toContain(`bk-mybase-${id}`);
    expect(other.err).toMatch(/pull access denied|not found/);
    // A step of sandbox B that asks the local registry of A: 403 (the address is not the builder of A), or no route.
    const reach = await docker("b", ["build", "--progress", "plain", "--no-cache", "--build-arg", `REGISTRY=${registries[sandboxA]}`, "."], join(dir, "local-reach"));
    console.log(`a step of sandbox B to the local registry of sandbox A:\n${reach.err.split("\n").filter((line) => /served|refused/.test(line)).join("\n")}`);
    expect(reach.code, reach.err).toBe(0);
    // The output lines of the step ("#5 0.040 refused: ..."), not the echo of the RUN command.
    expect(reach.err).toMatch(/#\d+ [\d.]+ refused: .*(403 Forbidden|refused|timed out|unreachable)/);
    expect(reach.err).not.toMatch(/#\d+ [\d.]+ served: /);
  }, 600_000);

  test("a # syntax= frontend and RUN --network=none: a new network namespace with only the loopback device", async () => {
    const out = join(dir, "no-network-out");
    const built = await docker("a", ["build", "--progress", "plain", "--output", `type=local,dest=${out}`, "."], join(dir, "no-network"));
    expect(built.code, built.err).toBe(0);
    // The frontend of the syntax line did the build.
    expect(built.err).toContain(`${IMAGES}:dockerfile-1.29.0`);
    // One device (lo), and curl cannot connect (no route, no name server, no proxy).
    expect(readFileSync(join(out, "devices"), "utf8").trim()).toBe("1");
    expect(readFileSync(join(out, "result"), "utf8").trim()).toBe("no-network");
    expect(readFileSync(join(out, "curl"), "utf8")).toMatch(/curl: \(\d+\)/);
  }, 600_000);

  test("a builder that cannot run: docker build shows the sand: message at once, not a timeout", async () => {
    const built = await docker("c", ["build", "--progress", "plain", "."], join(dir, "plain"));
    console.log(`the answer of buildx (sandbox C):\n${built.err}`);
    expect(built.code).not.toBe(0);
    expect(built.err).toContain(`sand: the BuildKit builder of the sandbox needs the image ${MISSING_IMAGE}, and the engine cannot pull it`);
    expect(built.err).not.toContain("context deadline exceeded");
    // docker exec of the builder by hand: the message on stderr.
    const exec = await docker("c", ["exec", "sand-builder", "buildctl", "dial-stdio"]);
    expect(exec.code).not.toBe(0);
    expect(exec.err).toContain("sand: the BuildKit builder of the sandbox needs the image");
  }, 600_000);

  test("the preloaded builder image (the archive of the base image): loaded into the engine and run, with no pull", async () => {
    expect(ARCHIVE, "SAND_TEST_BUILDKIT_ARCHIVE: the archive of the stage buildkit-image").not.toBe("");
    const built = await docker("d", ["build", "-t", `bk-preloaded-${id}`, "."], join(dir, "plain"));
    expect(built.code, built.err).toBe(0);
    // The builder runs the loaded name, not an image of a registry.
    expect((await engine(["container", "inspect", "--format", "{{.Config.Image}}", builderName(sandboxD)])).out).toBe(BUILDKIT_LOCAL_IMAGE);
    expect((await engine(["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", BUILDKIT_LOCAL_IMAGE])).out).toBe("linux/amd64");
    // The names of the builder images in the engine, for the log.
    const names = await engine(["images", "--all", "--digests", "--no-trunc", "--format", "{{.Repository}} {{.Tag}} {{.Digest}} {{.ID}}"]);
    console.log(`the builder images of the engine:\n${names.out.split("\n").filter((line) => line.includes("buildkit")).join("\n")}`);
    const builderId = (await engine(["image", "inspect", "--format", "{{.Id}}", BUILDKIT_LOCAL_IMAGE])).out;
    const listed = (await docker("d", ["images", "--all", "--digests", "--no-trunc", "--format", "{{.Repository}} {{.Digest}} {{.ID}}"])).out;
    expect(listed).not.toContain(builderId);
    expect(listed).not.toContain("sand-builder.invalid");
  }, 600_000);

  test("a slow start of the builder (a new Docker host on Azure): the first docker build works, with no bootstrap first", async () => {
    // No builder yet: the first build makes it, and the engine takes SLOW_START_MS to start it (more than the 20 s of
    // the connect of gRPC and the 20 s of the bootstrap of buildx together). The broker answers the dial of buildx at
    // once and holds its bytes until buildkitd runs (docs/docker-design.md, "A slow start of the builder").
    expect((await engine(["container", "inspect", builderName(sandboxE)])).code).not.toBe(0);
    const began = performance.now();
    const built = await docker("e", ["build", "--progress", "plain", "-t", `bk-slow-${id}`, "."], join(dir, "plain"));
    const seconds = Math.round((performance.now() - began) / 1000);
    console.log(`the first build of sandbox E (a slow start of the builder): ${seconds} s, exit ${built.code}\n${built.err.split("\n").slice(0, 8).join("\n")}`);
    expect(built.code, built.err).toBe(0);
    expect(built.err).not.toContain("context deadline exceeded");
    expect(built.err).toContain('building with "sand" instance using remote driver');
    // The start was slow (the delay was there, once), and the builder of sandbox E runs.
    expect(slowStarts).toBe(1);
    expect(performance.now() - began).toBeGreaterThanOrEqual(SLOW_START_MS);
    expect((await engine(["container", "inspect", "--format", "{{.State.Running}}", builderName(sandboxE)])).out).toBe("true");
    // A second build: the builder runs, no slow start.
    const again = await docker("e", ["build", "-t", `bk-slow-${id}`, "."], join(dir, "plain"));
    expect(again.code, again.err).toBe(0);
    expect(slowStarts).toBe(1);
  }, 600_000);

  test("a slow start of the Docker host (a new Azure Docker host): the tunnel of the sandbox holds the dial, the first docker build works", async () => {
    // The Docker host of sandbox F does not run yet: the first build starts it, and it takes HOST_START_MS (more than the
    // 20 s of the connect of gRPC and the 20 s of the bootstrap of buildx together). The tunnel of the sandbox answers
    // the dial of buildx at once and holds its bytes until the broker answers (docs/docker-design.md, "A slow start of
    // the builder").
    expect(hostStarts).toBe(0);
    const began = performance.now();
    const built = await docker("f", ["build", "--progress", "plain", "-t", `bk-host-${id}`, "."], join(dir, "plain"));
    const seconds = Math.round((performance.now() - began) / 1000);
    console.log(`the first build of sandbox F (a slow start of the Docker host): ${seconds} s, exit ${built.code}\n${built.err.split("\n").slice(0, 8).join("\n")}\nthe tunnel: ${tunnelLines.join(" | ")}`);
    expect(built.code, built.err).toBe(0);
    expect(built.err).not.toContain("context deadline exceeded");
    expect(built.err).toContain('building with "sand" instance using remote driver');
    // The Docker host started once and was slow; the tunnel held the dial (and gave it to the broker).
    expect(hostStarts).toBe(1);
    expect(performance.now() - began).toBeGreaterThanOrEqual(HOST_START_MS);
    expect(tunnelLines.filter((line) => line.startsWith("the dial of the builder is held"))).toHaveLength(1);
    expect(tunnelLines.filter((line) => line.startsWith("the held dial of the builder goes on to the exec"))).toHaveLength(1);
    expect((await engine(["container", "inspect", "--format", "{{.State.Running}}", builderName(sandboxF)])).out).toBe("true");
    // A second build: the Docker host runs, nothing is held.
    const again = await docker("f", ["build", "-t", `bk-host-${id}`, "."], join(dir, "plain"));
    expect(again.code, again.err).toBe(0);
    expect(tunnelLines.filter((line) => line.startsWith("the dial of the builder is held"))).toHaveLength(1);
  }, 600_000);
});
