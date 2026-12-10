/**
 * Measure the exec stream tunnel of the Docker host (docs/docker-design.md, "Slice 4: decisions", open item 1).
 *
 * The path that it measures: src/backends/azure-stream.ts (the control plane side) -> a WebSocket with the JSON frames of
 * the Azure exec stream (base64) -> src/docker-host/dial.ts as a process -> a TCP echo server in place of the broker.
 * By default the exec stream is the fake of test/fake-docker-hosts.ts on this computer. Thus the numbers show the cost of
 * the framing, base64 and the processes, not of the network or of Azure.
 *
 * It measures:
 * - the open time: from the WebSocket to the "ready" frame (the broker is already up);
 * - the latency: one small message and its echo, many times (p50, p95, max);
 * - the throughput: a large block through the tunnel and back (the echo sends it back while it comes).
 *
 * Usage: bun scripts/measure-docker-tunnel.ts [--mib 64] [--rounds 500] [--opens 20]
 *
 * A real measure needs a Docker host on Azure (see docs/docker-design.md). Then give SAND_MEASURE_EXEC_URL (the
 * exec stream of the Docker host, from AzureApi.terminal) and SAND_MEASURE_EXEC_TOKEN. The program connects to the
 * broker (port 2375) and sends "GET /_ping" requests for the latency; the throughput needs a container that echoes
 * (for example `socat TCP-LISTEN:7,fork EXEC:cat` with the label sand.publish) and SAND_MEASURE_PORT.
 */

import { parseArgs } from "node:util";
import type { ByteStream } from "../src/contract/backend.ts";
import { dialExec } from "../src/backends/azure-stream.ts";
import { fakeExecStream } from "../test/fake-docker-hosts.ts";

const { values } = parseArgs({
  options: {
    mib: { type: "string", default: "64" },
    rounds: { type: "string", default: "500" },
    opens: { type: "string", default: "20" },
  },
});
const MIB = Number(values.mib);
const ROUNDS = Number(values.rounds);
const OPENS = Number(values.opens);

/** An echo server that sends each chunk back at once. */
function startEcho(): { port: number; stop(): void } {
  const listener = Bun.listen<{ queue: Uint8Array[] }>({
    hostname: "127.0.0.1",
    port: 0,
    allowHalfOpen: true,
    socket: {
      open(socket) {
        socket.data = { queue: [] };
      },
      data(socket, chunk) {
        const data = new Uint8Array(chunk);
        if (socket.data.queue.length > 0) return void socket.data.queue.push(data);
        const written = socket.write(data);
        if (written < data.length) socket.data.queue.push(data.subarray(Math.max(written, 0)));
      },
      drain(socket) {
        while (socket.data.queue.length > 0) {
          const next = socket.data.queue[0]!;
          const written = socket.write(next);
          if (written < next.length) {
            socket.data.queue[0] = next.subarray(Math.max(written, 0));
            return;
          }
          socket.data.queue.shift();
        }
      },
      end(socket) {
        socket.end();
      },
    },
  } as Bun.TCPSocketListenOptions<{ queue: Uint8Array[] }>);
  return { port: listener.port, stop: () => listener.stop(true) };
}

const real = process.env.SAND_MEASURE_EXEC_URL;
const echo = real ? null : startEcho();
const exec = real ? null : fakeExecStream({ SAND_DIAL_BROKER_PORT: String(echo!.port), SAND_DIAL_ENGINE: "/nonexistent/docker.sock" });
const url = real ?? exec!.url;
const token = real ? (process.env.SAND_MEASURE_EXEC_TOKEN ?? "") : "exec-token";
const port = Number(process.env.SAND_MEASURE_PORT || (real ? 2375 : echo!.port));

const open = (): Promise<ByteStream> =>
  dialExec({ url, token, command: "/usr/local/bin/sand-docker-dial", start: { port, sandbox: "measure", egress: "open" }, timeoutMs: 180_000 });

function stats(samples: number[]): string {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return `p50 ${at(0.5).toFixed(2)} ms, p95 ${at(0.95).toFixed(2)} ms, max ${sorted.at(-1)!.toFixed(2)} ms (${samples.length} samples)`;
}

/** Read from the stream until `count` bytes came. */
function reader(stream: ByteStream): (count: number) => Promise<void> {
  let have = 0;
  let want = 0;
  let wake: (() => void) | null = null;
  stream.attach({
    data: (chunk) => {
      have += chunk.length;
      if (wake && have >= want) {
        const done = wake;
        wake = null;
        done();
      }
    },
    end: () => undefined,
    close: (error) => {
      if (error) console.error(`the stream closed: ${error}`);
    },
  });
  return (count) => {
    want += count;
    if (have >= want) return Promise.resolve();
    return new Promise((resolve) => (wake = resolve));
  };
}

// The open time. The first open can start the engine; it is not in the samples.
(await open()).close();
const opens: number[] = [];
for (let i = 0; i < OPENS; i++) {
  const begin = performance.now();
  const stream = await open();
  opens.push(performance.now() - begin);
  stream.close();
}
console.log(`open (WebSocket to "ready"): ${stats(opens)}`);

// The latency.
{
  const stream = await open();
  const read = reader(stream);
  const ping = real && !process.env.SAND_MEASURE_PORT ? new TextEncoder().encode("GET /_ping HTTP/1.1\r\nHost: docker\r\n\r\n") : new Uint8Array(64);
  const samples: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    const begin = performance.now();
    stream.write(ping);
    // A real broker answers with a different size: wait for some bytes.
    await read(real && !process.env.SAND_MEASURE_PORT ? 1 : ping.length);
    samples.push(performance.now() - begin);
  }
  console.log(`latency (${ping.length} bytes and the answer): ${stats(samples)}`);
  stream.close();
}

// The throughput.
if (!real || process.env.SAND_MEASURE_PORT) {
  const stream = await open();
  const read = reader(stream);
  const block = new Uint8Array(256 * 1024).fill(120);
  const total = MIB * 1024 * 1024;
  const begin = performance.now();
  const back = read(total);
  for (let sent = 0; sent < total; sent += block.length) {
    stream.write(block);
    // Let the reads go on: do not put all the data in memory at once.
    if ((sent / block.length) % 16 === 15) await Bun.sleep(0);
  }
  await back;
  const seconds = (performance.now() - begin) / 1000;
  console.log(`throughput (${MIB} MiB through the tunnel and back): ${(MIB / seconds).toFixed(1)} MiB/s each way, ${seconds.toFixed(2)} s`);
  stream.close();
}

exec?.stop();
echo?.stop();
process.exit(0);
