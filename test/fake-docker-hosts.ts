import { EventEmitter } from "node:events";
import { join } from "node:path";
import { main as dialMain, settingsFrom } from "../src/docker-host/dial.ts";
import { dialExec } from "../src/backends/azure-stream.ts";
import { FakeBackend, type FakeBackendOptions } from "../src/backends/fake.ts";
import type { DockerHostInfo, DockerHosts, PlacementInfo, PlacementState } from "../src/contract/backend.ts";
import { SandError, type ExecRequest, type ExecResult, type Placement } from "../src/contract/types.ts";

/**
 * The fakes of the Docker host of a cloud sandbox (docs/docker-design.md, section 4):
 * - a fake of the exec stream of the Azure API: a WebSocket server that runs the bridge of src/docker-host/dial.ts,
 *   with the JSON frames of the API (stdout and stdin in base64). By default the bridge runs in the test process (its
 *   `main` on a fake stdin and stdout): a new Bun process for each connection takes from 0.1 s to more than 1 s on a
 *   busy machine, and a test with some connections then ran into the test timeout. `{ process: true }` runs dial.ts
 *   as a process, as the base image does (the tests of the program itself);
 * - an echo server in place of the broker;
 * - a cloud backend with Docker hosts: the agent sandboxes of FakeBackend, and Docker hosts that `dial` reaches
 *   through the fake exec stream.
 */

const DIAL = join(import.meta.dir, "..", "src", "docker-host", "dial.ts");

export interface FakeExecServer {
  url: string;
  /** The number of exec streams. */
  streams: number;
  stop(): void;
}

/** A fake of `wss://.../sandboxes/<id>/exec/stream` that runs the bridge of dial.ts with the environment. */
export function fakeExecStream(env: Record<string, string>, options: { echoPreamble?: boolean; process?: boolean } = {}): FakeExecServer {
  const state = { streams: 0 };
  interface Data {
    process?: Bun.Subprocess<"pipe", "pipe", "pipe">;
    /** The stdin of a bridge in the test process. */
    stdin?: { write(data: Uint8Array): void; end(): void };
  }
  const settings = settingsFrom(env);
  /** The bridge in the test process: its output goes to the socket in order, the exit code after it. */
  const runInProcess = (socket: Bun.ServerWebSocket<Data>) => {
    const input = new EventEmitter();
    let ended = false;
    socket.data.stdin = {
      write: (data) => void (ended || input.emit("data", data)),
      end: () => {
        if (ended) return;
        ended = true;
        input.emit("end");
      },
    };
    const write = (data: Uint8Array | string, written?: () => void) => {
      socket.send(JSON.stringify({ type: "stdout", data: Buffer.from(data).toString("base64") }));
      written?.();
    };
    void dialMain(settings, { input, write }).then((code) => {
      socket.send(JSON.stringify({ type: "exit_code", exitCode: code }));
      socket.close(1000, "Process exited");
    });
  };
  const server = Bun.serve<Data>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, self) {
      if (request.headers.get("authorization") !== "Bearer exec-token") return new Response("", { status: 401 });
      return self.upgrade(request, { data: {} }) ? undefined : new Response("", { status: 400 });
    },
    websocket: {
      message(socket, message) {
        const frame = JSON.parse(String(message)) as { type: string; data?: string; start?: { command: string } };
        if (frame.type === "start") {
          state.streams += 1;
          // A shell message before the program: the reader must skip it.
          if (options.echoPreamble) socket.send(JSON.stringify({ type: "stdout", data: Buffer.from("Welcome\r\n").toString("base64") }));
          if (!options.process) return runInProcess(socket);
          const child = Bun.spawn(["bun", DIAL], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
          socket.data.process = child;
          const out = (async () => {
            for await (const chunk of child.stdout) socket.send(JSON.stringify({ type: "stdout", data: Buffer.from(chunk).toString("base64") }));
          })();
          const err = (async () => {
            for await (const chunk of child.stderr) socket.send(JSON.stringify({ type: "stderr", data: Buffer.from(chunk).toString("base64") }));
          })();
          // The exit code after the last output.
          void Promise.all([child.exited, out, err]).then(([code]) => {
            socket.send(JSON.stringify({ type: "exit_code", exitCode: code }));
            socket.close(1000, "Process exited");
          });
        } else if (frame.type === "stdin" && frame.data) {
          socket.data.stdin?.write(new Uint8Array(Buffer.from(frame.data, "base64")));
          const child = socket.data.process;
          child?.stdin.write(Buffer.from(frame.data, "base64"));
          void child?.stdin.flush();
        }
      },
      close(socket) {
        // The API ends the program with the stream.
        socket.data.stdin?.end();
        const child = socket.data.process;
        if (!child) return;
        void child.stdin.end();
        // The API ends the program with the stream.
        setTimeout(() => child.kill(), 200);
      },
    },
  });
  return {
    url: `ws://127.0.0.1:${server.port}/subscriptions/s/resourceGroups/r/sandboxGroups/g/sandboxes/dh/exec/stream`,
    get streams() {
      return state.streams;
    },
    stop: () => void server.stop(true),
  };
}

/**
 * A TCP echo server (the broker in the Docker host). It keeps the data until the client ends, then sends it back and
 * ends: thus a test sees that a half-close keeps the other direction open.
 */
export async function echoServer(): Promise<{ port: number; connections: number; server: { close(): void } }> {
  const result = { port: 0, connections: 0, server: { close: () => undefined } as { close(): void } };
  const listener = Bun.listen<{ chunks: Uint8Array[] }>({
    hostname: "127.0.0.1",
    port: 0,
    allowHalfOpen: true,
    socket: {
      open(socket) {
        result.connections += 1;
        socket.data = { chunks: [] };
      },
      data(socket, chunk) {
        socket.data.chunks.push(new Uint8Array(chunk));
      },
      async end(socket) {
        const all = Buffer.concat(socket.data.chunks);
        let at = 0;
        while (at < all.length) {
          const written = socket.write(all.subarray(at));
          if (written < 0) return;
          at += written;
          if (at < all.length) await Bun.sleep(1);
        }
        socket.end();
      },
    },
  } as Bun.TCPSocketListenOptions<{ chunks: Uint8Array[] }>);
  result.port = listener.port;
  result.server = { close: () => listener.stop(true) };
  return result;
}

interface FakeHost {
  ref: string;
  sandboxId: string;
  userId: string;
  state: PlacementState;
}

/** A cloud backend with Docker hosts. The Docker hosts are not in `list`; `dockerHosts.list` gives them. */
export class DockerCloud extends FakeBackend {
  readonly hosts = new Map<string, FakeHost>();
  /** The create requests of the Docker hosts. */
  readonly created: Parameters<DockerHosts["create"]>[0][] = [];
  /** The tunnel starts in the agent sandboxes (the "docker" step of the preparation). */
  tunnelStarts = 0;
  /** The number of running containers that each Docker host reports. */
  containers = 0;
  /** The ports of the dial calls. */
  readonly dials: number[] = [];
  /**
   * The relay listener of the Docker hosts (RELAY_LISTEN_START): its answer, or null for an image with no sand-iroh.
   * The default prints an endpoint ID. `relayStarts` has the arguments and the allow list of each start.
   */
  relayAnswer: ((args: { url: string; sandbox: string; egress: string; allow: string }) => ExecResult) | null = () => ({
    exitCode: 0,
    stdout: new TextEncoder().encode(`endpoint ${"cd".repeat(32)}\n`),
    stderr: new Uint8Array(),
  });
  readonly relayStarts: { ref: string; url: string; sandbox: string; egress: string; allow: string }[] = [];
  /** The writes of the allow file at a revocation (RELAY_ALLOW_SET): the ref and the allow list. */
  readonly allowWrites: { ref: string; allow: string }[] = [];
  /** The platform authority of each Docker host (the read of the control plane, `sand-host-ca-read`). Null: none. */
  hostCa: string | null = null;
  /** The authority checks in the agent sandboxes (HOST_CA_SCRIPT): the ref and the PEM. */
  readonly caChecks: { ref: string; pem: string }[] = [];
  /** The answer of the authority check in the agent sandbox. */
  caAnswer = "same";
  private hostCounter = 0;
  readonly dockerHosts: DockerHosts;
  /** The VNet connection of new compute (SAND_AZURE_VNET_CONNECTION; slice 3 of the relay). Not there: none. */
  network: string | undefined;

  constructor(
    private readonly exec_: () => FakeExecServer,
    options: FakeBackendOptions = {},
  ) {
    super({ kind: "azure", ...options });
    this.dockerHosts = {
      create: async (request) => {
        this.created.push(request);
        const ref = `dh-${++this.hostCounter}`;
        this.hosts.set(ref, { ref, sandboxId: request.sandboxId, userId: request.userId, state: "running" });
        const placement: Placement & { network?: string } = { backend: this.kind, ref, generation: 0 };
        if (this.network) placement.network = this.network;
        return placement;
      },
      dial: async (placement, target) => {
        const host = this.hosts.get(placement.ref);
        if (!host) throw new SandError("not_found", `no Docker host "${placement.ref}"`);
        if (host.state !== "running") throw new SandError("backend", "azure: the Docker host connection failed: the sandbox is stopped");
        this.dials.push(target.port);
        return dialExec({ url: this.exec_().url, token: "exec-token", command: "/usr/local/bin/sand-docker-dial", start: { ...target, sandbox: target.sandboxId }, timeoutMs: 20_000 });
      },
      list: async (): Promise<DockerHostInfo[]> =>
        [...this.hosts.values()].map((host) => ({ placement: { backend: this.kind, ref: host.ref, generation: 0 }, sandboxId: host.sandboxId, userId: host.userId, state: host.state })),
    };
  }

  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    const ok = (text: string): ExecResult => ({ exitCode: 0, stdout: new TextEncoder().encode(text), stderr: new Uint8Array() });
    const host = this.hosts.get(placement.ref);
    if (host) {
      if (host.state !== "running") throw new SandError("bad_state", "the Docker host is stopped");
      if (request.argv[0] === "true") return ok("");
      if (request.argv[0] === "sh" && request.argv[3] === "sand-host-ca-read") return ok(this.hostCa ?? "");
      // Only the containers of the agent count (the label sand.broker), not the BuildKit builder of the sandbox.
      if (request.argv[0] === "sh" && request.argv[2]?.includes("docker ps -q --filter label=sand.broker")) return ok(`${this.containers}\n`);
      if (request.argv[0] === "bash" && request.argv[3] === "sand-relay-listen") {
        const args = { url: request.argv[4]!, sandbox: request.argv[5]!, egress: request.argv[6]!, allow: request.env?.SAND_RELAY_ALLOW ?? "" };
        this.relayStarts.push({ ref: placement.ref, ...args });
        return this.relayAnswer ? this.relayAnswer(args) : ok("no-relay\n");
      }
      if (request.argv[0] === "bash" && request.argv[3] === "sand-relay-allow") {
        this.allowWrites.push({ ref: placement.ref, allow: request.env?.SAND_RELAY_ALLOW ?? "" });
        return ok("done\n");
      }
      return { exitCode: 127, stdout: new Uint8Array(), stderr: new TextEncoder().encode("unknown command") };
    }
    if (request.argv[0] === "bash" && request.argv[2]?.includes("sand-docker-tunnel")) {
      this.tunnelStarts += 1;
      return ok("started\n");
    }
    if (request.argv[0] === "sh" && request.argv[3] === "sand-host-ca") {
      this.caChecks.push({ ref: placement.ref, pem: request.env?.SAND_HOST_CA ?? "" });
      return ok(`${this.caAnswer}\n`);
    }
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) return ok(`${"ab".repeat(32)}\n`);
    if (request.argv[0] === "sh") return ok("");
    return super.exec(placement, request);
  }

  override async create(request: Parameters<FakeBackend["create"]>[0]): Promise<Placement> {
    const placement: Placement & { network?: string } = await super.create(request);
    if (this.network) placement.network = this.network;
    return placement;
  }

  protected override knows(ref: string): boolean {
    return this.hosts.has(ref) || super.knows(ref);
  }

  override async inspect(placement: Placement): Promise<PlacementInfo | null> {
    const host = this.hosts.get(placement.ref);
    if (host) return { placement, sandboxId: "", name: "", state: host.state };
    return super.inspect(placement);
  }

  override async start(placement: Placement): Promise<void> {
    const host = this.hosts.get(placement.ref);
    if (host) {
      host.state = "running";
      return;
    }
    return super.start(placement);
  }

  override async stop(placement: Placement): Promise<void> {
    const host = this.hosts.get(placement.ref);
    if (host) {
      host.state = "stopped";
      return;
    }
    return super.stop(placement);
  }

  override async remove(placement: Placement, options: { keepState: boolean }): Promise<void> {
    if (this.hosts.delete(placement.ref)) return;
    if (placement.ref.startsWith("dh-")) throw new SandError("not_found", `no Docker host "${placement.ref}"`);
    return super.remove(placement, options);
  }
}
