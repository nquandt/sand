import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BIND_REFUSAL, DIAL_MAGIC, FrameReader, frame } from "../src/docker-host/dial.ts";

/**
 * The Docker host with a real engine (docs/docker-design.md, "Slice 4: decisions"). A privileged container of the base
 * image (recipe 17 or later: it has dockerd and iptables) is the Docker host. `docker exec -i` is the exec stream: it
 * runs src/docker-host/dial.ts of this checkout as root (as sand-docker-dial does with sudo), which starts dockerd and the broker of this checkout, and connects.
 *
 * Run: SAND_TEST_DOCKER_HOST=1 [SAND_TEST_DOCKER_HOST_IMAGE=sand-base:latest] bun test test/docker-host-engine.test.ts
 * It pulls busybox in the Docker host (the network of the engine).
 */

const enabled = process.env.SAND_TEST_DOCKER_HOST === "1";
const image = process.env.SAND_TEST_DOCKER_HOST_IMAGE || "sand-base:latest";
const root = join(import.meta.dir, "..");
const name = `sand-dh-test-${process.pid}`;
const sandbox = "sbx_enginetest";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface DialResult {
  ready: boolean;
  data: string;
  error: string;
}

/**
 * One connection through the bridge: the start frame and the bytes; then all the answer, until the other side closes.
 * `halfClose`: also end the data to the port (as `docker attach` does). An HTTP client does not.
 */
async function dialOnce(port: number, payload: string, options: { halfClose?: boolean; timeoutMs?: number } = {}): Promise<DialResult> {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const child = Bun.spawn(
    ["docker", "exec", "-i", "-u", "0", "-e", "SAND_DIAL_BROKER=/usr/local/bin/bun /src/src/docker-broker/broker.ts", name, "/usr/local/bin/bun", "/src/src/docker-host/dial.ts"],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, MSYS_NO_PATHCONV: "1" } },
  );
  child.stdin.write(frame("s", encoder.encode(JSON.stringify({ port, sandbox, egress: "open" }))));
  child.stdin.write(frame("d", encoder.encode(payload)));
  if (options.halfClose) child.stdin.write(frame("c"));
  await child.stdin.flush();
  const result: DialResult = { ready: false, data: "", error: "" };
  const reader = new FrameReader();
  let preamble = "";
  let started = false;
  const timer = setTimeout(() => child.kill(), timeoutMs);
  outer: for await (const chunk of child.stdout) {
    let bytes = new Uint8Array(chunk);
    if (!started) {
      preamble += decoder.decode(bytes);
      const at = preamble.indexOf(DIAL_MAGIC);
      if (at < 0) continue;
      started = true;
      bytes = encoder.encode(preamble.slice(at + DIAL_MAGIC.length));
    }
    for (const item of reader.push(bytes)) {
      if (item.kind === "r") result.ready = true;
      else if (item.kind === "d") result.data += decoder.decode(item.data);
      else if (item.kind === "e") result.error += decoder.decode(item.data);
      // "c": the port ended its data. The tunnel client then ends the connection of the Docker CLI, which closes.
      else if (item.kind === "x" || item.kind === "c") break outer;
    }
  }
  clearTimeout(timer);
  void child.stdin.end();
  child.kill();
  return result;
}

const http = (method: string, path: string, body?: unknown) => {
  const text = body === undefined ? "" : JSON.stringify(body);
  return `${method} ${path} HTTP/1.1\r\nHost: docker\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`;
};

async function docker(args: string[]): Promise<{ code: number; out: string }> {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, out: out + err };
}

describe.skipIf(!enabled)("the Docker host with a real dockerd (SAND_TEST_DOCKER_HOST=1)", () => {
  beforeAll(async () => {
    const started = await docker(["run", "-d", "--rm", "--privileged", "--name", name, "-v", `${root}:/src:ro`,
      // A volume, not the overlay root of the container: overlay on overlay fails (the disk of an Azure sandbox is not overlay).
      "-v", "/var/lib/docker", "--entrypoint", "sleep", image, "infinity"]);
    expect(started.code).toBe(0);
  }, 120_000);
  afterAll(async () => {
    await docker(["rm", "-f", name]);
  }, 60_000);

  test("the first connection starts dockerd and the broker; the broker answers", async () => {
    const answer = await dialOnce(2375, http("GET", "/_ping"));
    expect(answer.error).toBe("");
    expect(answer.ready).toBe(true);
    expect(answer.data).toStartWith("HTTP/1.1 200");
    expect(answer.data).toEndWith("OK");
    // The broker listens only on the loopback address of the Docker host.
    const listening = await docker(["exec", name, "sh", "-c", "cat /proc/net/tcp | awk '$4 == \"0A\" {print $2}'"]);
    expect(listening.out).toContain("0100007F:0947");
    expect(listening.out).not.toContain("00000000:0947");
  }, 240_000);

  test("a bind of a path gets the refusal of a cloud sandbox", async () => {
    const answer = await dialOnce(2375, http("POST", "/containers/create", { Image: "busybox:latest", HostConfig: { Binds: ["/workspace/app:/app"] } }));
    expect(answer.data).toStartWith("HTTP/1.1 403");
    expect(answer.data).toContain(BIND_REFUSAL.slice(0, 60));
  }, 60_000);

  test("a published port of a container is reachable; a different port is not", async () => {
    const pulled = await dialOnce(2375, http("POST", "/images/create?fromImage=busybox&tag=latest"));
    expect(pulled.data).toStartWith("HTTP/1.1 200");
    const created = await dialOnce(
      2375,
      http("POST", "/containers/create", {
        Image: "busybox:latest",
        Cmd: ["sh", "-c", "mkdir -p /www && echo hello-from-the-docker-host > /www/index.html && httpd -f -p 8080 -h /www"],
        ExposedPorts: { "8080/tcp": {} },
        HostConfig: { PortBindings: { "8080/tcp": [{ HostPort: "18080" }] } },
      }),
    );
    expect(created.data).toStartWith("HTTP/1.1 201");
    const id = (JSON.parse(created.data.slice(created.data.indexOf("\r\n\r\n") + 4).replace(/^[0-9a-f]+\r\n/, "").replace(/\r\n0\r\n\r\n$/, "")) as { Id: string }).Id;
    const startedContainer = await dialOnce(2375, http("POST", `/containers/${id}/start`));
    expect(startedContainer.data).toStartWith("HTTP/1.1 204");

    let page: DialResult = { ready: false, data: "", error: "" };
    for (let i = 0; i < 20 && !page.data.includes("hello-from-the-docker-host"); i++) {
      page = await dialOnce(18080, "GET /index.html HTTP/1.0\r\n\r\n");
      if (!page.data) await Bun.sleep(500);
    }
    expect(page.data).toContain("hello-from-the-docker-host");

    const other = await dialOnce(19999, "x");
    expect(other.ready).toBe(false);
    expect(other.error).toContain("no running container of this sandbox publishes the port 19999");
  }, 300_000);
});
