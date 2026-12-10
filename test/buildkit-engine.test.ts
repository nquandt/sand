// BuildKit in a sandbox with a real engine (docs/docker-design.md, "BuildKit in a sandbox"; docs/ci.md, the job
// `buildkit`). The Docker broker runs as a process in front of the engine of the machine, as on the Docker host of a
// cloud sandbox, and the docker CLI talks to it as the sandbox does: the builder `sand` of /etc/sand-env, a
// BuildKit build, Compose, the egress of the steps through the egress proxy of Sand (src/proxy/proxy.ts) on an
// internal network (the Docker backend with an egress that is not open), the refusals, and a second sandbox.
//
// It needs a Linux engine, the docker CLI with the buildx plugin in /usr/local/lib/docker/cli-plugins (as in the
// base image) and the Compose plugin, and SAND_TEST_BUILDKIT=1 (it pulls images and builds). CI runs it in the job
// `buildkit` on a GitHub-hosted runner. Each wait is on a signal (a log line, the end of a command), not on a time.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokerSettings, buildProxies } from "../src/backends/docker.ts";
import { builderName, LABEL_BUILDER } from "../src/docker-broker/builder.ts";
import { KNOWN_CONTENT_HOSTS } from "../src/control/feeds.ts";

/** A host that the proxy of sandbox A reads (a rule): the pulls of buildkitd get their tokens there. */
const MITM_HOST = "auth.docker.io";
const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const enabled = process.env.SAND_TEST_BUILDKIT === "1" && process.platform === "linux";
const root = join(import.meta.dir, "..");

/** The images of the test, by digest (alpine 3.22, and oven/bun 1.3.14 alpine for the egress proxy). */
const ALPINE = "alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f";
const BUN = "oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0";
/**
 * The egress allow list of sandbox A: Docker Hub (the content hosts of src/control/feeds.ts, and the other blob hosts
 * of the Docker allow list: Docker Hub picks one) and the Alpine packages.
 */
const ALLOW_HOSTS = [...new Set([
  "registry-1.docker.io", "auth.docker.io", ...KNOWN_CONTENT_HOSTS["registry-1.docker.io"]!,
  "production.cloudflare.docker.com", "docker-images-prod.6aa30f8b08e16409b46e0173d6de2f56.r2.cloudflarestorage.com",
  "dl-cdn.alpinelinux.org",
])];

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

/** Read a stream until a line has `text`; the stream stays open. Rejects when the stream ends first. */
async function waitForLine(stream: ReadableStream<Uint8Array>, text: string, what: string): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`${what} ended before "${text}": ${seen.slice(-2000)}`);
    seen += decoder.decode(value, { stream: true });
    if (seen.includes(text)) {
      reader.releaseLock();
      return;
    }
  }
}

describe.skipIf(!enabled)("BuildKit in a sandbox, with a real engine (SAND_TEST_BUILDKIT=1)", () => {
  const id = `bk${Date.now().toString(36)}`;
  const sandboxA = `${id}a`;
  const sandboxB = `${id}b`;
  const networkA = `sand-${id}-a`;
  const networkB = `sand-${id}-b`;
  const proxyName = `sand-${id}-proxy`;
  let dir = "";
  let proxyCa = "";
  const brokers: Bun.Subprocess[] = [];
  /** The environment of the docker CLI of each sandbox: its HOME (with ~/.docker) and DOCKER_HOST. */
  const client: Record<"a" | "b", Record<string, string>> = { a: {}, b: {} };
  const docker = (sandbox: "a" | "b", args: string[], cwd?: string, extra: Record<string, string> = {}) =>
    run(["docker", ...args], { ...client[sandbox], ...extra }, cwd);

  /** Start a broker process for a sandbox (the settings of the Docker backend), on a Unix socket; wait for its line. */
  async function startBroker(sandbox: string, network: string, env: Record<string, string>, closed: boolean, ca?: string): Promise<string> {
    const socket = join(dir, `${sandbox}.sock`);
    const child = Bun.spawn(["bun", join(root, "src/docker-broker/broker.ts")], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        SAND_BROKER_SANDBOX: sandbox,
        SAND_BROKER_NETWORK: network,
        SAND_BROKER_LISTEN: socket,
        SAND_BROKER_ENV: JSON.stringify(env),
        SAND_BROKER_EGRESS: closed ? "closed" : "open",
        SAND_BROKER_CPUS: "2",
        SAND_BROKER_MEMORY_MB: "2048",
        ...(ca ? { SAND_BROKER_BUILDKIT_CA: ca } : {}),
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    brokers.push(child);
    await waitForLine(child.stdout, `sand-docker-broker: sandbox ${sandbox}`, `the broker of ${sandbox}`);
    return `unix://${socket}`;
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
    // A rule on auth.docker.io (a harmless header): the proxy reads its HTTPS requests with its authority, as it does
    // for a host with credentials (a package feed). The pulls of buildkitd get their tokens there: they work only if
    // the builder trusts the authority of the sandbox (SAND_BROKER_BUILDKIT_CA).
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
    const hostA = await startBroker(sandboxA, networkA, settingsA.env, true, proxyCa);
    const hostB = await startBroker(sandboxB, networkB, {}, false);
    // The IP of the proxy on the network of sandbox A, as the Docker backend reads it (networkAddress).
    const proxyIp = (await engine(["inspect", "--format", `{{(index .NetworkSettings.Networks "${networkA}").IPAddress}}`, proxyName])).out;
    expect(proxyIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    for (const [key, host, env] of [["a", hostA, settingsA.env], ["b", hostB, {}]] as ["a" | "b", string, Record<string, string>][]) {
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
      // The same Dockerfile with no named context: the builder does not read the images of the engine.
      "local-from/Dockerfile": `FROM bk-base-${id}\nRUN true\n`,
      "egress-allowed/Dockerfile": `FROM ${ALPINE}\nRUN apk add --no-cache curl >/dev/null && curl --version | head -1\n`,
      "egress-refused/Dockerfile": `FROM ${ALPINE}\nRUN wget -q -T 20 -O- http://example.com/\n`,
      "egress-direct/Dockerfile": `FROM ${ALPINE}\nRUN env -u http_proxy -u HTTP_PROXY -u https_proxy -u HTTPS_PROXY wget -q -T 20 -O- http://93.184.215.14/\n`,
      "insecure/Dockerfile": `FROM ${ALPINE}\nRUN --security=insecure true\n`,
      "plain/Dockerfile": `FROM ${ALPINE}\nRUN echo plain > /plain\n`,
      "diag/Dockerfile": `FROM ${ALPINE}\nRUN cat /etc/resolv.conf /etc/hosts; env | sort; wget -q -T 5 -O- http://example.com/ 2>&1 | head -2 || true\n`,
      // A step to a host that the proxy reads (MITM_HOST): it trusts the authority of the sandbox only with the secret
      // sand-ca (the CA bundle of the sandbox), the line of docs/docker-design.md ("The certificate authority in a step").
      "ca-step/Dockerfile": [
        `FROM ${ALPINE}`,
        "RUN apk add --no-cache curl >/dev/null",
        "RUN --mount=type=secret,id=sand-ca \\",
        "    if [ -f /run/secrets/sand-ca ]; then export SSL_CERT_FILE=/run/secrets/sand-ca NODE_EXTRA_CA_CERTS=/run/secrets/sand-ca; fi; \\",
        `    curl -fsS -o /dev/null "https://${MITM_HOST}/token?service=registry.docker.io&scope=repository:library/alpine:pull" && echo ca-step-ok`,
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
    for (const sandbox of [sandboxA, sandboxB]) {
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
    await engine(["rm", "-f", proxyName]);
    await engine(["network", "rm", networkA, networkB]);
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  test("/etc/sand-env makes the builder sand and uses it: no output, and no connection to the builder", async () => {
    const env = await run(["sh", "-c", `. ${join(root, "images/base/sand-env")}`], client.a);
    expect(env).toEqual({ code: 0, out: "", err: "" });
    // The shell gets BUILDX_BUILDER=sand: `docker build` (the Docker CLI hands it to buildx) uses the builder named by
    // BUILDX_BUILDER, else the builder of the Docker context ("default"), not the global builder of `buildx use`.
    for (const key of ["a", "b"] as const) {
      const shell = await run(["sh", "-c", `. ${join(root, "images/base/sand-env")} && printf %s "$BUILDX_BUILDER"`], client[key]);
      expect(shell).toEqual({ code: 0, out: "sand", err: "" });
      client[key].BUILDX_BUILDER = shell.out;
    }
    const instance = join(client.a.HOME!, ".docker", "buildx", "instances", "sand");
    expect(existsSync(instance)).toBe(true);
    expect(readFileSync(instance, "utf8")).toContain("docker-container://sand-builder");
    // The create did not reach the builder: the broker makes the builder at the first request for it.
    expect((await engine(["container", "inspect", builderName(sandboxA)])).code).not.toBe(0);
    // Sandbox B gets the same.
    expect(await run(["sh", "-c", `. ${join(root, "images/base/sand-env")}`], client.b)).toEqual({ code: 0, out: "", err: "" });
  }, 60_000);

  test("docker build: a cache mount, a heredoc, COPY --link and stages; docker images shows the short name; docker run", async () => {
    const built = await docker("a", ["build", "--progress", "plain", "-t", `bk-features-${id}`, "."], join(dir, "features"));
    if (built.code !== 0) {
      // TEMPORARY diagnostics.
      const tar = join(dir, "features.tar");
      const exported = await docker("a", ["buildx", "build", "--progress", "plain", "-t", `bk-features-${id}`, "-o", `type=docker,dest=${tar}`, "."], join(dir, "features"));
      console.log("DIAG export", exported.code, exported.err.slice(-1500));
      console.log("DIAG tar", (await run(["tar", "-tvf", tar])).out);
      const loaded = await run(["sh", "-c", `docker load -i ${tar}`], client.a);
      console.log("DIAG load", loaded.code, loaded.out, loaded.err);
      const diag = await docker("a", ["build", "--progress", "plain", "--no-cache", "."], join(dir, "diag"));
      console.log("DIAG step", diag.code, diag.err.slice(-4000));
    }
    expect(built.code, built.err).toBe(0);
    // The builder of the sandbox did the build (the buildx builder sand), not the BuildKit of the engine.
    expect(built.err).toContain('building with "sand" instance using remote driver');
    const images = await docker("a", ["images", "--format", "{{.Repository}}:{{.Tag}}"]);
    expect(images.out.split("\n")).toContain(`bk-features-${id}:latest`);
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
    // With no named context, FROM an image of the engine does not resolve: the builder reads registries, not the engine.
    const local = await docker("a", ["build", "-t", `bk-local-${id}`, "."], join(dir, "local-from"));
    expect(local.code).not.toBe(0);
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
    // The pulls of the builds above got their tokens from MITM_HOST through the proxy: buildkitd trusted the authority.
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
    expect(own.err).toContain("privileged containers are not allowed");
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
    expect(privileged.err).toContain("privileged containers are not allowed");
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
});
