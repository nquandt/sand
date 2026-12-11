// A fake tunnel to a broker on a TCP port, with a Docker host that starts until the test opens a gate (the held dial,
// src/docker-host/held-dial.ts).
import { expect } from "bun:test";
import { connect, type Socket } from "node:net";
import type { Dialer, TunnelConnection } from "../src/docker-host/tunnel.ts";

/**
 * The tunnel to the fake broker. `host()`: the Docker host of each new connection (a promise: it starts until the
 * test resolves it, or it fails). `exec`: the exec tunnel (the connection is there at once, ready when the host runs);
 * else the relay (the connection comes when the host runs).
 */
export function fakeDialer(brokerPort: () => number, host: () => Promise<void>, exec: boolean): Dialer & { dials: number } {
  const dialer = ((port: number) => {
    dialer.dials += 1;
    expect(port).toBe(2375);
    return new Promise<TunnelConnection>((resolve, reject) => {
      let socket: Socket | null = null;
      const queue: Buffer[] = [];
      let ended = false;
      let closed = false;
      let ready = false;
      const connection = {
        write: (data: Uint8Array) => (socket ? void socket.write(data) : void queue.push(Buffer.from(data))),
        end: () => (socket ? void socket.end() : void (ended = true)),
        close: () => {
          closed = true;
          socket?.destroy();
        },
        ondata: (_data: Uint8Array) => undefined,
        onend: () => undefined,
        onclose: (_error?: string) => undefined,
        buffered: 0,
        onready: () => undefined,
      } as TunnelConnection;
      if (exec) Object.defineProperty(connection, "ready", { get: () => ready });
      if (exec) resolve(connection);
      host().then(
        () => {
          if (closed) return;
          const opened = connect({ host: "127.0.0.1", port: brokerPort() }, () => {
            socket = opened;
            for (const data of queue.splice(0)) opened.write(data);
            if (ended) opened.end();
            if (exec) {
              ready = true;
              connection.onready?.();
            } else resolve(connection);
          });
          opened.on("data", (data: Buffer) => connection.ondata(new Uint8Array(data)));
          opened.on("end", () => connection.onend());
          opened.on("close", () => connection.onclose());
          opened.on("error", () => undefined);
        },
        (error: Error) => (exec ? connection.onclose(error.message) : reject(error)),
      );
    });
  }) as Dialer & { dials: number };
  dialer.dials = 0;
  return dialer;
}

/** A gate: the start of the Docker host, until the test opens it. */
export function gate() {
  let open: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  promise.catch(() => undefined);
  return { promise, open, fail };
}

