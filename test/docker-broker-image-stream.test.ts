import { describe, expect, test } from "bun:test";
import { type BrokerScope, startBroker } from "../src/docker-broker/broker.ts";
import { NamespaceStream, Remover, streamsImageNames } from "../src/docker-broker/images.ts";

const scope: BrokerScope = { sandbox: "s1", network: "sand-box-g1", nanoCpus: 2e9, memoryBytes: 2 ** 31, pidsLimit: 2048, env: {} };

/** All the output of a NamespaceStream for the input, cut into pieces of `size` bytes. */
async function through(input: string, size: number): Promise<string> {
  const stream = new NamespaceStream("s1");
  const out: Buffer[] = [];
  stream.on("data", (data: Buffer) => out.push(data));
  const done = new Promise((resolve) => stream.on("end", resolve));
  const bytes = Buffer.from(input);
  for (let offset = 0; offset < bytes.length; offset += size) stream.write(bytes.subarray(offset, offset + size));
  stream.end();
  await done;
  return Buffer.concat(out).toString();
}

function chunked(...pieces: string[]): string {
  return `${pieces.map((piece) => `${Buffer.byteLength(piece).toString(16)}\r\n${piece}\r\n`).join("")}0\r\n\r\n`;
}

/** Decode a chunked body (to compare the content, not the cut). */
function unchunk(body: string): string {
  let rest = body;
  let out = "";
  for (;;) {
    const end = rest.indexOf("\r\n");
    const size = Number.parseInt(rest.slice(0, end), 16);
    if (size === 0) return out;
    out += rest.slice(end + 2, end + 2 + size);
    rest = rest.slice(end + 2 + size + 2);
  }
}

const tagged = '{"stream":"Successfully tagged sand.invalid/s1/e2e-tiny:latest\n"}\r\n';
const other = '{"stream":"Successfully tagged sand.invalid/s2/x:1\n"}\r\n';

describe("docker broker: the namespace in streamed answers", () => {
  test("the remover: each cut of the input gives the same output", () => {
    const input = Buffer.from("a sand.invalid/s1/b sand.invalid/s10/c sand.invalid/s1sand.invalid/s1/d sand.inv");
    const expected = "a b sand.invalid/s10/c sand.invalid/s1d sand.inv";
    for (let size = 1; size <= input.length; size++) {
      const remover = new Remover(Buffer.from("sand.invalid/s1/"));
      const out: Buffer[] = [];
      for (let offset = 0; offset < input.length; offset += size) out.push(remover.push(input.subarray(offset, offset + size)));
      out.push(remover.end());
      expect(Buffer.concat(out).toString()).toBe(expected);
    }
  });

  test("a chunked build answer, cut anywhere (also in a chunk size and in the name)", async () => {
    const head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
    const body = chunked('{"stream":"Step 1/1 : FROM alpine\n"}\r\n', tagged.slice(0, 40), tagged.slice(40), '{"aux":{"ID":"sha256:ab"}}\r\n', other);
    const want = '{"stream":"Step 1/1 : FROM alpine\n"}\r\n{"stream":"Successfully tagged e2e-tiny:latest\n"}\r\n{"aux":{"ID":"sha256:ab"}}\r\n' + other;
    for (const size of [1, 2, 3, 7, 16, 1000]) {
      const out = await through(head + body, size);
      expect(out.startsWith(head)).toBe(true);
      expect(unchunk(out.slice(head.length))).toBe(want);
      expect(out.endsWith("0\r\n\r\n")).toBe(true);
    }
  });

  test("a body with a Content-Length gets its new length; a body up to the close is changed as it comes", async () => {
    const error = '{"message":"no such image: sand.invalid/s1/app:1"}';
    const out = await through(`HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${error.length}\r\n\r\n${error}`, 5);
    expect(out).toBe('HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 34\r\n\r\n{"message":"no such image: app:1"}');
    expect(await through(`HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n${tagged}${tagged}`, 3)).toBe(
      `HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n${'{"stream":"Successfully tagged e2e-tiny:latest\n"}\r\n'.repeat(2)}`,
    );
    // An answer with no body (a tag) goes on as it is.
    expect(await through("HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n", 4)).toBe("HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n");
  });

  test("the routes: JSON streams, not an archive", () => {
    for (const path of ["/build", "/events", "/commit", "/system/df", "/images/create", "/images/app/push", "/images/app/history"]) expect(streamsImageNames(path)).toBe(true);
    for (const path of ["/images/get", "/images/app/get", "/containers/c1/logs", "/containers/c1/attach"]) expect(streamsImageNames(path)).toBe(false);
  });

  test("a classic build through the broker shows the name that the sandbox gave", async () => {
    let target = "";
    const engine = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        target = new URL(request.url).search;
        const parts = [tagged.slice(0, 33), tagged.slice(33), '{"stream":"done\n"}\r\n'];
        return new Response(
          new ReadableStream({
            pull(controller) {
              const next = parts.shift();
              if (next === undefined) controller.close();
              else controller.enqueue(new TextEncoder().encode(next));
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    const broker = startBroker({ scope, engine: { host: "127.0.0.1", port: engine.port } }, "127.0.0.1:0");
    try {
      const port = (await broker.ready).port!;
      const answer = await fetch(`http://127.0.0.1:${port}/v1.47/build?t=e2e-tiny`, { method: "POST", headers: { "content-type": "application/x-tar" }, body: new Uint8Array(0) });
      expect(answer.status).toBe(200);
      expect(await answer.text()).toBe('{"stream":"Successfully tagged e2e-tiny:latest\n"}\r\n{"stream":"done\n"}\r\n');
      expect(new URLSearchParams(target).get("t")).toBe("sand.invalid/s1/e2e-tiny:latest");
    } finally {
      broker.close();
      engine.stop(true);
    }
  });
});
