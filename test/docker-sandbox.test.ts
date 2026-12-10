import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokerName, DockerBackend, dockerKey, LABEL_BROKER } from "../src/backends/docker.ts";
import type { Placement } from "../src/contract/types.ts";

/**
 * The Docker commands in a Docker sandbox, end to end (docs/docker-design.md, slice 2): a sandbox with the egress
 * proxy and the egress mode "deny", its broker container, `docker compose` with Postgres in the sandbox, stop and
 * start, and the delete. The test builds a small image with the broker, the Docker CLI and Compose (not the whole
 * base image). It needs a Linux engine on /var/run/docker.sock and SAND_TEST_DOCKER_SANDBOX=1 (it pulls images), for
 * example in a Linux container:
 *   docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v <repo>:/repo:ro -e SAND_TEST_DOCKER_SANDBOX=1 \
 *     oven/bun:1-alpine sh -c 'apk add -q docker-cli docker-cli-compose docker-cli-buildx && cp -r /repo /w && cd /w && bun test test/docker-sandbox.test.ts'
 */
function enabled(): boolean {
  if (process.env.SAND_TEST_DOCKER_SANDBOX !== "1" || process.platform === "win32" || !existsSync("/var/run/docker.sock")) return false;
  const result = Bun.spawnSync(["docker", "info", "--format", "{{.OSType}}"], { timeout: 15_000 });
  return result.exitCode === 0 && result.stdout.toString().trim() === "linux";
}

/**
 * The test image: Ubuntu 24.04 as the base image, with libnss-myhostname and the same "hosts:" line (the names
 * <name>.sand.localhost are 127.0.0.1 and ::1), the broker and the port forwarder (as in the base image), Bun (the
 * proxy), the Docker CLI and Compose, curl, the Postgres client, and the .NET 8 SDK (from Ubuntu) with a small program
 * (built here, because the sandbox has the egress mode "deny": no NuGet in the sandbox). The base image has no .NET
 * SDK (a project installs it with mise).
 */
const IMAGE_DOCKERFILE = `FROM oven/bun:1 AS broker
COPY broker.ts forwarder.ts names.ts half-open.ts /src/
RUN bun build --compile /src/broker.ts --outfile /sand-docker-broker \\
    && bun build --compile /src/forwarder.ts --outfile /sand-docker-ports

FROM docker:cli AS cli

FROM ubuntu:24.04
RUN apt-get update \\
    && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends \\
        ca-certificates curl dotnet-sdk-8.0 libnss-myhostname openssl postgresql-client \\
    && rm -rf /var/lib/apt/lists/* \\
    && sed -i -E 's/^hosts:.*/hosts: files myhostname dns/' /etc/nsswitch.conf
COPY --from=broker /usr/local/bin/bun /usr/local/bin/bun
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1
COPY tc /opt/tc
RUN cd /opt/tc && dotnet build -c Release -o /opt/tc/out && chmod -R a+rX /opt/tc
COPY --from=broker /sand-docker-broker /usr/local/bin/sand-docker-broker
COPY --from=broker /sand-docker-ports /usr/local/bin/sand-docker-ports
COPY proxy.ts /usr/local/lib/sand/proxy.ts
LABEL sand.image.version=17
`;

/**
 * A .NET program with no code for Sand. With no argument: Testcontainers.PostgreSql starts Postgres and the program
 * runs a query. With "hold": it starts Postgres and waits (a kill of it leaves the cleanup to Ryuk, slice 3c). With a
 * URL: HttpClient gets it (the HTTPS names of slice 3b).
 */
const TC_PROJECT = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net8.0</TargetFramework>
    <Nullable>enable</Nullable>
    <ImplicitUsings>enable</ImplicitUsings>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Testcontainers.PostgreSql" Version="4.4.0" />
    <PackageReference Include="Npgsql" Version="8.0.5" />
  </ItemGroup>
</Project>
`;
const TC_PROGRAM = `using Npgsql;
using Testcontainers.PostgreSql;

if (args.Length > 0 && args[0] == "hold")
{
    var held = new PostgreSqlBuilder().WithImage("postgres:16-alpine").Build();
    await held.StartAsync();
    Console.WriteLine($"started {held.Id}");
    await Task.Delay(Timeout.Infinite);
}
if (args.Length > 0)
{
    using var http = new HttpClient();
    Console.WriteLine(await http.GetStringAsync(args[0]));
    return;
}
var postgres = new PostgreSqlBuilder().WithImage("postgres:16-alpine").Build();
await postgres.StartAsync();
Console.WriteLine($"mapped {postgres.Hostname}:{postgres.GetMappedPublicPort(5432)}");
await using (var connection = new NpgsqlConnection(postgres.GetConnectionString()))
{
    await connection.OpenAsync();
    await using var command = new NpgsqlCommand("select 'tc-' || (40 + 2)", connection);
    Console.WriteLine(await command.ExecuteScalarAsync());
}
await postgres.DisposeAsync();
`;

function docker(...args: string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(["docker", ...args], { timeout: 300_000 });
  return { code: result.exitCode, out: result.stdout.toString().trim(), err: result.stderr.toString().trim() };
}

if (enabled()) {
  describe("docker sandbox: the Docker commands", () => {
    const id = Date.now().toString(36);
    const image = `sand-docker-sandbox-test:${id}`;
    const sandboxId = `sbx_dk${id}`;
    const name = `dk${id}`;
    const backend = new DockerBackend();
    let placement: Placement;

    const sh = async (script: string, timeoutMs = 300_000) => {
      const result = await backend.exec(placement, { argv: ["sh", "-c", script], cwd: "/workspace/proj", timeoutMs });
      return { code: result.exitCode, out: new TextDecoder().decode(result.stdout).trim(), err: new TextDecoder().decode(result.stderr).trim() };
    };
    const byLabel = (kind: "container" | "volume" | "network") =>
      (kind === "container" ? docker("ps", "--all", "--quiet", "--filter", `label=${LABEL_BROKER}=${sandboxId}`) : docker(kind, "ls", "--quiet", "--filter", `label=${LABEL_BROKER}=${sandboxId}`)).out
        .split(/\s+/)
        .filter(Boolean);

    beforeAll(async () => {
      const context = mkdtempSync(join(tmpdir(), "sand-docker-sandbox-"));
      try {
        writeFileSync(join(context, "Dockerfile"), IMAGE_DOCKERFILE);
        // The broker and the forwarder with each module they import (a missing one fails the build of the image).
        for (const file of ["broker.ts", "forwarder.ts", "names.ts", "half-open.ts"]) {
          copyFileSync(join(import.meta.dir, "..", "src", "docker-broker", file), join(context, file));
        }
        mkdirSync(join(context, "tc"));
        writeFileSync(join(context, "tc", "tc.csproj"), TC_PROJECT);
        writeFileSync(join(context, "tc", "Program.cs"), TC_PROGRAM);
        copyFileSync(join(import.meta.dir, "..", "src", "proxy", "proxy.ts"), join(context, "proxy.ts"));
        const built = docker("build", "-q", "-t", image, context);
        if (built.code !== 0) throw new Error(built.err);
      } finally {
        rmSync(context, { recursive: true, force: true });
      }
      placement = await backend.create({
        sandboxId,
        generation: 1,
        spec: { name, backend: "docker", image, credentials: "outside", egress: { mode: "deny", allowHosts: [] }, limits: { cpus: 1, memoryMb: 1024 } },
      });
      const files = [
        "services:",
        "  db:",
        "    image: postgres:16-alpine",
        "    environment: { POSTGRES_PASSWORD: pw }",
        "    ports: ['5432:5432']",
        "    volumes: ['./initdb:/docker-entrypoint-initdb.d:ro', 'pgdata:/var/lib/postgresql/data']",
        "    healthcheck: { test: ['CMD', 'pg_isready', '-U', 'postgres'], interval: 1s, timeout: 3s, retries: 60 }",
        "  client:",
        "    image: postgres:16-alpine",
        "    profiles: [client]",
        "    environment: { PGPASSWORD: pw }",
        "    depends_on: { db: { condition: service_healthy } }",
        "volumes:",
        "  pgdata: {}",
      ].join("\n");
      await backend.putFile(placement, "/workspace/proj/compose.yaml", new TextEncoder().encode(`${files}\n`));
      await backend.putFile(placement, "/workspace/proj/initdb/init.sql", new TextEncoder().encode("create table t (v text); insert into t values ('from-workspace');\n"));
    }, 600_000);

    afterAll(async () => {
      if (placement) await backend.remove(placement, { keepState: false }).catch(() => {});
      docker("rmi", "-f", image);
    }, 120_000);

    test("the sandbox has DOCKER_HOST at its broker, and only the broker has the engine socket", async () => {
      expect((await sh("echo $DOCKER_HOST")).out).toBe("tcp://sand-docker:2375");
      const mounts = docker("inspect", "--format", "{{json .Mounts}}", placement.ref).out;
      expect(mounts).not.toContain("docker.sock");
      expect(docker("inspect", "--format", "{{json .Mounts}}", brokerName(dockerKey(name, sandboxId), 1)).out).toContain("/var/run/docker.sock");
      expect(docker("inspect", "--format", "{{.HostConfig.ReadonlyRootfs}} {{json .HostConfig.CapDrop}}", brokerName(dockerKey(name, sandboxId), 1)).out).toBe('true ["ALL"]');
    }, 60_000);

    test("docker run -p 5432:5432: a client in the sandbox connects to localhost:5432; no port on the engine host", async () => {
      const run = await sh("docker run -d --name pga -e POSTGRES_PASSWORD=pw -p 5432:5432 postgres:16-alpine");
      expect(run.code, run.err).toBe(0);
      const query = await sh(
        "for i in $(seq 1 60); do PGPASSWORD=pw psql -h localhost -U postgres -tAc 'select 40 + 2' 2>/dev/null && exit 0; sleep 1; done; exit 1",
      );
      expect(query.out, query.err).toBe("42");
      // The answers of the engine show the binding, as a normal engine does.
      expect((await sh("docker port pga 5432")).out).toBe("0.0.0.0:5432");
      expect((await sh("docker ps --format '{{.Ports}}'")).out).toContain("0.0.0.0:5432->5432/tcp");
      // In the engine: no binding on the engine host.
      expect(docker("inspect", "--format", "{{json .HostConfig.PortBindings}}", `sand-${sandboxId}-pga`).out).toBe("{}");
      // A random port (-p 5432): a port of the range of the sandbox, also on localhost.
      const random = await sh("docker run -d --name pgb -e POSTGRES_PASSWORD=pw -p 5432 postgres:16-alpine >/dev/null && docker port pgb 5432");
      expect(random.out, random.err).toMatch(/^0\.0\.0\.0:3\d{4}$/);
      const port = random.out.split(":")[1];
      const second = await sh(`for i in $(seq 1 60); do PGPASSWORD=pw psql -h localhost -p ${port} -U postgres -tAc 'select 7' 2>/dev/null && exit 0; sleep 1; done; exit 1`);
      expect(second.out, second.err).toBe("7");
      // A remove: the forwarder stops listening.
      expect((await sh("docker rm -f pga pgb")).code).toBe(0);
      const gone = await sh("for i in $(seq 1 20); do pg_isready -h localhost -p 5432 -t 1 >/dev/null 2>&1 || { echo closed; exit 0; }; sleep 0.5; done; echo open");
      expect(gone.out).toBe("closed");
    }, 600_000);

    test(".NET Testcontainers with Postgres works with no code for Sand (dotnet run in the sandbox)", async () => {
      // Ryuk is on (slice 3c): it gets the scoped socket of the broker.
      const env = await sh("echo $TESTCONTAINERS_HOST_OVERRIDE ${TESTCONTAINERS_RYUK_DISABLED:-on}");
      expect(env.out).toBe("localhost on");
      const run = await sh("cd /opt/tc && dotnet out/tc.dll 2>&1", 600_000);
      expect(run.code, `${run.out}\n${run.err}`).toBe(0);
      expect(run.out).toMatch(/mapped localhost:3\d{4}/);
      expect(run.out).toContain("tc-42");
      // The program removed its container. Ryuk ran: in the engine, its socket is the scoped socket of the broker.
      expect((await sh("docker ps -a --filter ancestor=postgres:16-alpine --filter label=org.testcontainers=true --quiet")).out).toBe("");
      const ryuk = docker("ps", "-a", "--filter", `label=${LABEL_BROKER}=${sandboxId}`, "--format", "{{.ID}} {{.Image}}").out.split("\n").find((line) => line.includes("ryuk"));
      if (ryuk) {
        const mounts = docker("inspect", "--format", "{{json .Mounts}}", ryuk.split(" ")[0]!).out;
        expect(mounts).toContain(`sand-socket-${sandboxId}-g1`);
        expect(mounts).not.toContain('"Source":"/var/run/docker.sock"');
      }
      // Ryuk stops 10 seconds after the program, and removes itself.
      const done = await sh("for i in $(seq 1 60); do [ -z \"$(docker ps -a --filter label=org.testcontainers=true --quiet)\" ] && exit 0; sleep 1; done; docker ps -a; exit 1", 120_000);
      expect(done.code, done.out).toBe(0);
    }, 900_000);

    test("Ryuk (slice 3c): a kill of the test program; Ryuk removes its containers in about 30 seconds", async () => {
      const script = [
        "cd /opt/tc",
        "dotnet out/tc.dll hold > /tmp/hold.log 2>&1 &",
        "pid=$!",
        "for i in $(seq 1 240); do grep -q '^started' /tmp/hold.log && break; sleep 1; done",
        "grep '^started' /tmp/hold.log || { cat /tmp/hold.log; exit 1; }",
        "docker ps --filter label=org.testcontainers=true --format '{{.Image}}' | sort",
        "kill -9 $pid",
        "start=$(date +%s)",
        "for i in $(seq 1 90); do [ -z \"$(docker ps -a --filter ancestor=postgres:16-alpine --filter label=org.testcontainers=true --quiet)\" ] && { echo removed-after $(( $(date +%s) - start )); exit 0; }; sleep 1; done",
        "echo not-removed; docker ps -a",
      ].join("\n");
      const run = await sh(script, 600_000);
      expect(run.out, run.err).toMatch(/testcontainers\/ryuk/);
      const seconds = Number(/removed-after (\d+)/.exec(run.out)?.[1] ?? "999");
      expect(seconds, run.out).toBeLessThanOrEqual(45);
      // Ryuk removes itself too.
      const done = await sh("for i in $(seq 1 60); do [ -z \"$(docker ps -a --filter label=org.testcontainers=true --quiet)\" ] && exit 0; sleep 1; done; exit 1", 120_000);
      expect(done.code).toBe(0);
    }, 900_000);

    test("the scoped socket (slice 3c): docker ps in a container shows only the containers of the agent", async () => {
      const key = dockerKey(name, sandboxId);
      const broker = brokerName(key, 1);
      const view = [
        "docker ps -a --format '{{.Names}}' | sort",
        `docker inspect ${broker} >/dev/null 2>&1 && echo sees-broker`,
        `docker stop sand-${key}-g1-proxy >/dev/null 2>&1 && echo stops-proxy`,
        `docker stop ${placement.ref} >/dev/null 2>&1 && echo stops-sandbox`,
        `docker stop ${broker} >/dev/null 2>&1 && echo stops-broker`,
        "docker run --rm -v /etc:/host alpine:latest true >/dev/null 2>&1 && echo host-path",
        "echo end",
      ].join("; ");
      const run = await sh(`docker run --name sockview -v /var/run/docker.sock:/var/run/docker.sock docker:cli sh -c "${view}"`, 300_000);
      expect(run.code, run.err).toBe(0);
      expect(run.out.split("\n")).toEqual(["sockview", "end"]);
      // In the engine: a read-only mount of the socket volume, not the engine socket.
      const mounts = JSON.parse(docker("inspect", "--format", "{{json .Mounts}}", `sand-${sandboxId}-sockview`).out) as { Type: string; Name?: string; Source: string; RW: boolean }[];
      expect(mounts.map((mount) => [mount.Type, mount.Name, mount.RW])).toEqual([["volume", `sand-socket-${sandboxId}-g1`, false]]);
      expect(JSON.stringify(mounts)).not.toContain('"Source":"/var/run/docker.sock"');
      // The broker, the proxy and the sandbox run.
      expect(docker("inspect", "--format", "{{.State.Running}}", broker).out).toBe("true");
      expect(docker("inspect", "--format", "{{.State.Running}}", placement.ref).out).toBe("true");
      expect((await sh("docker rm -f sockview")).code).toBe(0);
    }, 300_000);

    test("compose with Postgres: up, a client connects, the sandbox connects, and ps shows only the project", async () => {
      const up = await sh("docker compose up -d --wait db");
      expect(up.code, up.err).toBe(0);
      const query = await sh("docker compose run --rm client psql -h db -U postgres -tAc 'select v from t'");
      expect(query.out, query.err).toBe("from-workspace");
      // The sandbox reaches the container on the sandbox network ("bridge" for the sandbox).
      const address = (await sh("docker inspect --format '{{.NetworkSettings.Networks.bridge.IPAddress}}' proj-db-1")).out;
      expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      const connect = await sh(`bun -e "const s = await Bun.connect({ hostname: '${address}', port: 5432, socket: { data() {} } }); console.log('connected'); s.end();"`);
      expect(connect.out, connect.err).toBe("connected");
      // The published port of Compose on localhost (the forwarder).
      const local = await sh("PGPASSWORD=pw psql -h localhost -U postgres -tAc 'select v from t'");
      expect(local.out, local.err).toBe("from-workspace");
      // The sandbox sees only the containers of its agent; sand does not list them as sandboxes.
      expect((await sh("docker ps -a --format '{{.Names}}'")).out).toBe("proj-db-1");
      expect((await backend.list()).filter((info) => info.sandboxId === sandboxId)).toHaveLength(1);
    }, 600_000);

    test("a container of the agent cannot use the broker, and has no way out (egress deny)", async () => {
      // Direct to the broker (no proxy): 403. Out through the proxy: 403 (deny). Direct out: no route (internal network).
      const script = [
        "wget -q -O- -T 5 http://example.com/ >/dev/null 2>&1 && echo proxy-out || echo proxy-no-way-out",
        "unset http_proxy HTTP_PROXY https_proxy HTTPS_PROXY",
        "wget -q -O- -T 5 http://sand-docker:2375/_ping 2>&1; echo",
        "wget -q -O- -T 5 http://example.com/ >/dev/null 2>&1 && echo direct-out || echo direct-no-way-out",
      ].join("; ");
      const ping = await sh(`docker run --rm alpine:latest sh -c '${script}'`);
      expect(ping.out).toContain("403");
      expect(ping.out).toContain("proxy-no-way-out");
      expect(ping.out).toContain("direct-no-way-out");
      // The sandbox itself uses the broker.
      expect((await sh("docker version --format '{{.Server.Os}}'")).out).toBe("linux");
    }, 300_000);

    let namesAuthority = "";
    test("HTTPS names (slice 3b): https://<service>.<project>.sand.localhost with curl and .NET, no -p, a verified certificate", async () => {
      // The names are loopback names for each program of the C library (nss-myhostname, its canonical name is
      // "localhost"); they go to no proxy.
      expect((await sh("getent hosts web.site.sand.localhost")).out).toMatch(/^(127\.0\.0\.1|::1)\s+localhost/);
      expect((await sh("echo $NODE_EXTRA_CA_CERTS $SSL_CERT_FILE")).out).toBe("/etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt");
      // The authority of the names: in /state (key 0600), in the system list, with the name constraints.
      namesAuthority = (await sh("cat /usr/local/share/ca-certificates/sand-names.crt")).out;
      expect(namesAuthority).toContain("BEGIN CERTIFICATE");
      expect((await sh("cat /state/sand/names-ca/ca.crt")).out).toBe(namesAuthority);
      expect((await sh("stat -c %a /state/sand/names-ca/ca.key /state/sand/names-ca")).out).toBe("600\n700");
      expect((await sh("openssl x509 -in /state/sand/names-ca/ca.crt -noout -ext nameConstraints")).out).toMatch(/Permitted:\s+DNS:sand\.localhost/);

      const compose = ["services:", "  web:", "    image: nginx:alpine", "    volumes: ['./html:/usr/share/nginx/html:ro']"].join("\n");
      await backend.putFile(placement, "/workspace/site/compose.yaml", new TextEncoder().encode(`${compose}\n`));
      await backend.putFile(placement, "/workspace/site/html/index.html", new TextEncoder().encode("hello from web\n"));
      const up = await sh("cd /workspace/site && docker compose up -d --wait");
      expect(up.code, up.err).toBe(0);
      const curl = await sh("for i in $(seq 1 30); do curl -sS --fail https://web.site.sand.localhost/ && exit 0; sleep 1; done; exit 1");
      expect(curl.out, curl.err).toBe("hello from web");
      expect((await sh("curl -sS --fail http://web.site.sand.localhost/")).out).toBe("hello from web");
      const dotnet = await sh("cd /opt/tc && dotnet out/tc.dll https://web.site.sand.localhost/ 2>&1", 300_000);
      expect(dotnet.out, dotnet.err).toBe("hello from web");

      // A container name and the label sand.domain; an unknown name gets the list of the names.
      const run = await sh("docker run -d --name hello --label sand.domain=greet nginx:alpine");
      expect(run.code, run.err).toBe(0);
      const greet = await sh("for i in $(seq 1 30); do curl -sS --fail https://greet.sand.localhost/ && exit 0; sleep 1; done; exit 1");
      expect(greet.out, greet.err).toContain("Welcome to nginx");
      expect((await sh("curl -sS --fail https://hello.sand.localhost/")).out).toContain("Welcome to nginx");
      const unknown = await sh("curl -sS -w '\\n%{http_code}' https://nope.sand.localhost/");
      expect(unknown.out).toContain("https://web.site.sand.localhost/");
      expect(unknown.out).toEndWith("404");
      // No port of the engine host: the engine has no binding.
      expect(docker("inspect", "--format", "{{json .HostConfig.PortBindings}}", `sand-${sandboxId}-hello`).out).toBe("{}");

      expect((await sh("docker rm -f hello && cd /workspace/site && docker compose down")).code).toBe(0);
      const gone = await sh("curl -s -o /dev/null -w '%{http_code}' https://web.site.sand.localhost/");
      expect(gone.out).toBe("404");
    }, 600_000);

    test("stop stops the containers of the agent; start starts them again", async () => {
      await backend.stop(placement);
      expect(docker("ps", "--quiet", "--filter", `label=${LABEL_BROKER}=${sandboxId}`).out).toBe("");
      expect(docker("inspect", "--format", "{{.State.Running}}", brokerName(dockerKey(name, sandboxId), 1)).out).toBe("false");
      await backend.start(placement);
      const running = docker("ps", "--format", "{{.Names}}", "--filter", `label=${LABEL_BROKER}=${sandboxId}`).out;
      expect(running).toBe(`sand-${sandboxId}-proj-db-1`);
      const again = await sh("for i in $(seq 1 60); do docker compose exec -T db pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done; docker compose run --rm client psql -h db -U postgres -tAc 'select v from t'");
      expect(again.out, again.err).toBe("from-workspace");
      // The forwarder starts with the sandbox again.
      const local = await sh("for i in $(seq 1 30); do PGPASSWORD=pw psql -h localhost -U postgres -tAc 'select v from t' 2>/dev/null && exit 0; sleep 1; done; exit 1");
      expect(local.out, local.err).toBe("from-workspace");
      // The authority of the names stays (it is in /state), and it is in the system list again.
      expect((await sh("cat /usr/local/share/ca-certificates/sand-names.crt")).out).toBe(namesAuthority);
    }, 600_000);

    test("the delete removes the broker and the containers, volumes and networks of the agent", async () => {
      expect(byLabel("volume").length).toBeGreaterThan(0);
      await backend.remove(placement, { keepState: false });
      expect(byLabel("container")).toEqual([]);
      expect(byLabel("volume")).toEqual([]);
      expect(byLabel("network")).toEqual([]);
      expect(docker("inspect", brokerName(dockerKey(name, sandboxId), 1)).code).not.toBe(0);
    }, 300_000);
  });
} else {
  describe("docker sandbox: the Docker commands", () => {
    test.skip("set SAND_TEST_DOCKER_SANDBOX=1, with a Linux engine on /var/run/docker.sock", () => {});
  });
}
