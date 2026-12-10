import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrokerScope, LABEL_BROKER, startBroker } from "../src/docker-broker/broker.ts";

// A hijacked stream (attach, exec, `docker run`): the Docker CLI 29 ends its data (a half-close) after the 101, and
// the output of the container comes after that. node:net in Bun 1.3 drops such output (src/docker-broker/half-open.ts).

const scope: BrokerScope = { sandbox: "s1", network: "sand-box-g1", nanoCpus: 2e9, memoryBytes: 2048 * 1024 * 1024, pidsLimit: 2048, env: {} };

type EngineState = { head: string; upgraded: boolean; withStdin: boolean; stdin: string };

/**
 * A fake engine (Bun.listen: it can write after the half-close of its peer). GET /containers/<id>/json: a container of
 * the sandbox. An attach: the 101, then "late-output" and the end, at the half-close that the broker passes on (thus
 * surely after the half-close of the client), or at `release()` for a broker that does not pass it on (the scoped
 * socket with no stdin): the test calls it after the half-close of the client.
 */
function fakeEngine(): { port: number; stop: () => void; endSeen: () => boolean; release: () => void } {
  let endSeen = false;
  const waiting = new Set<Bun.Socket<EngineState>>();
  const output = (socket: Bun.Socket<EngineState>) => {
    if (!waiting.delete(socket)) return;
    socket.write(`late-output${socket.data.stdin}\n`);
    socket.end();
  };
  const listener = Bun.listen<EngineState>({
    hostname: "127.0.0.1",
    port: 0,
    allowHalfOpen: true,
    socket: {
      open(socket) {
        socket.data = { head: "", upgraded: false, withStdin: false, stdin: "" };
      },
      data(socket, chunk) {
        const state = socket.data;
        if (state.upgraded) return void (state.stdin += Buffer.from(chunk).toString("latin1"));
        state.head += Buffer.from(chunk).toString("latin1");
        if (!state.head.includes("\r\n\r\n")) return;
        const [method, target] = state.head.split(" ");
        if (method === "GET" && /\/containers\/[^/]+\/json$/.test(target!)) {
          const body = JSON.stringify({ Id: "c1", Config: { Labels: { [LABEL_BROKER]: scope.sandbox } } });
          socket.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
          socket.end();
          return;
        }
        state.upgraded = true;
        state.withStdin = /[?&]stdin=1/.test(target!);
        waiting.add(socket);
        socket.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
      },
      end(socket) {
        if (!socket.data.upgraded) return void socket.end();
        endSeen = true;
        output(socket);
      },
    },
  } as Bun.TCPSocketListenOptions<EngineState>);
  return { port: listener.port, stop: () => listener.stop(true), endSeen: () => endSeen, release: () => [...waiting].forEach(output) };
}

/**
 * An attach as the Docker CLI does it: the upgrade, (stdin,) a half-close after the 101, then read until the end.
 * `afterShut`: called after the half-close. No timer: a stream that never ends fails by the time limit of the test.
 */
async function attach(address: { hostname: string; port: number } | { unix: string }, stdin = "", afterShut?: () => void): Promise<string> {
  let received = "";
  let shut = false;
  return new Promise<string>((resolve, reject) => {
    Bun.connect({
      ...address,
      allowHalfOpen: true,
      socket: {
        data(socket, chunk) {
          received += Buffer.from(chunk).toString("latin1");
          if (!shut && received.includes("\r\n\r\n")) {
            shut = true;
            if (stdin) socket.write(stdin);
            socket.shutdown();
            afterShut?.();
          }
        },
        end(socket) {
          socket.end();
          resolve(received);
        },
        close() {
          resolve(received);
        },
        error(_socket, error) {
          reject(error);
        },
      },
    } as Bun.TCPSocketConnectOptions<undefined>).then((socket) => {
      socket.write(`POST /v1.47/containers/web/attach?stream=1&stdout=1&stderr=1${stdin ? "&stdin=1" : ""} HTTP/1.1\r\nHost: docker\r\nContent-Length: 0\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
    }, reject);
  });
}

describe("docker broker: a half-close of a hijacked stream", () => {
  test("the output after the half-close of the client comes through (TCP)", async () => {
    const engine = fakeEngine();
    const broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
    try {
      const port = (await broker.ready).port!;
      const answer = await attach({ hostname: "127.0.0.1", port });
      expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 101 UPGRADED");
      expect(answer).toEndWith("\r\n\r\nlate-output\n");
      expect(engine.endSeen()).toBe(true);
      // With stdin: the data, then the half-close, go on to the engine.
      expect(await attach({ hostname: "127.0.0.1", port }, " stdin-data")).toEndWith("\r\n\r\nlate-output stdin-data\n");
    } finally {
      broker.close();
      engine.stop();
    }
  });

  test("a client that ends its data before a request is closed (the probe of sand-docker-dial)", async () => {
    const engine = fakeEngine();
    const broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
    try {
      const port = (await broker.ready).port!;
      // Before the fix, the broker never closed such a connection: it stayed in CLOSE_WAIT and its CPU went to 100 %.
      // No timer: a connection that stays open fails by the time limit of the test.
      const closed = await new Promise<string>((resolve, reject) => {
        Bun.connect({
          hostname: "127.0.0.1",
          port,
          allowHalfOpen: true,
          socket: {
            open(socket) {
              socket.shutdown();
            },
            data() {},
            end(socket) {
              socket.end();
              resolve("closed");
            },
            close() {
              resolve("closed");
            },
            error(_socket, error) {
              reject(error);
            },
          },
        } as Bun.TCPSocketConnectOptions<undefined>).catch(reject);
      });
      expect(closed).toBe("closed");
      // The broker still answers.
      expect((await attach({ hostname: "127.0.0.1", port })).split("\r\n")[0]).toBe("HTTP/1.1 101 UPGRADED");
    } finally {
      broker.close();
      engine.stop();
    }
  });

  test.skipIf(process.platform === "win32")("the output after the half-close of the client comes through (the scoped socket)", async () => {
    const engine = fakeEngine();
    const dir = mkdtempSync(join(tmpdir(), "sand-socket-"));
    const path = join(dir, "docker.sock");
    const broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port }, allowFrom: ["192.0.2.1"] }, "127.0.0.1:0", path);
    try {
      await broker.ready;
      const answer = await attach({ unix: path }, "", () => engine.release());
      // No stdin: the broker does not read the end of the data of the client (a Unix socket listener of Bun closes there).
      expect(answer).toEndWith("\r\n\r\nlate-output\n");
    } finally {
      broker.close();
      engine.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
