// The answer of the broker to `buildctl dial-stdio` when the builder cannot run (src/docker-broker/dial-error.ts;
// docs/docker-design.md, "Errors of the builder"): an HTTP/2 client (node:http2, as a gRPC client) gets the gRPC status
// and the `sand:` message for each request. No real engine, no timers.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { connect as connectH2 } from "node:http2";
import { createServer, type Server } from "node:net";
import { GRPC_FAILED_PRECONDITION, GrpcRefusal, grpcMessage, h2Frame, h2Settings, SettingsAckFilter, stdFrame } from "../src/docker-broker/dial-error.ts";

const MESSAGE = "sand: the BuildKit builder of the sandbox needs the image moby/buildkit@sha256:00, and the engine cannot pull it: 100% «denied»";
let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((socket) => {
    const refusal = new GrpcRefusal(MESSAGE, (bytes) => socket.write(bytes));
    refusal.start();
    socket.on("data", (chunk) => {
      if (!refusal.push(Buffer.from(chunk))) socket.end();
    });
    socket.on("error", () => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
});

afterAll(() => {
  server.close();
});

/** One gRPC request (a POST with a gRPC body): the headers of the answer. */
function request(session: ReturnType<typeof connectH2>, path: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ":method": "POST", ":path": path, "content-type": "application/grpc", te: "trailers" });
    let headers: Record<string, unknown> = {};
    stream.on("response", (answer) => {
      headers = { ...answer };
    });
    stream.on("error", reject);
    stream.on("close", () => resolve(headers));
    stream.resume();
    stream.end(Buffer.from([0, 0, 0, 0, 0]));
  });
}

test("each gRPC request gets FAILED_PRECONDITION and the message (percent-encoded), on one connection", async () => {
  const session = connectH2(`http://127.0.0.1:${port}`);
  try {
    const first = await request(session, "/moby.buildkit.v1.Control/ListWorkers");
    expect(first[":status"]).toBe(200);
    expect(first["content-type"]).toBe("application/grpc");
    expect(first["grpc-status"]).toBe(String(GRPC_FAILED_PRECONDITION));
    expect(decodeURIComponent(String(first["grpc-message"]))).toBe(MESSAGE);
    // The client waits for the builder with Info: the same answer.
    const second = await request(session, "/moby.buildkit.v1.Control/Info");
    expect(second["grpc-status"]).toBe(String(GRPC_FAILED_PRECONDITION));
  } finally {
    session.close();
  }
});

test("grpc-message: printable ASCII stays, other bytes and % are %XX of UTF-8", () => {
  expect(grpcMessage("sand: a b")).toBe("sand: a b");
  expect(grpcMessage("100% é\n")).toBe("100%25 %C3%A9%0A");
});

test("no HTTP/2 preface: the connection ends; a Docker exec frame has the stream and the length", () => {
  const written: Buffer[] = [];
  const refusal = new GrpcRefusal(MESSAGE, (bytes) => written.push(bytes));
  expect(refusal.push(Buffer.from("PRI * HTTP/2"))).toBe(true);
  expect(new GrpcRefusal(MESSAGE, () => {}).push(Buffer.from("GET / HTTP/1.1\r\n"))).toBe(false);
  expect(written).toEqual([]);
  expect([...stdFrame(2, Buffer.from("ab"))]).toEqual([2, 0, 0, 0, 0, 0, 0, 2, 0x61, 0x62]);
});

test("the held dial: the filter gives buildkitd the bytes of the client with no ACK of the SETTINGS of the broker, in any chunks", () => {
  const preface = Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
  const settings = h2Frame(0x4, 0, 0, Buffer.from([0, 4, 0, 0x10, 0, 0]));
  const ack = h2Frame(0x4, 0x1, 0);
  const headers = h2Frame(0x1, 0x4, 1, Buffer.from([0x83, 0x86]));
  const later = Buffer.concat([ack, h2Frame(0x0, 0x1, 1, Buffer.from("data"))]);
  const all = Buffer.concat([preface, settings, ack, headers, later]);
  const expected = Buffer.concat([preface, settings, headers, later]);
  expect(h2Settings().equals(h2Frame(0x4, 0, 0))).toBe(true);
  for (const size of [1, 2, 7, 9, 24, 1000]) {
    const filter = new SettingsAckFilter();
    const out: Buffer[] = [];
    for (let at = 0; at < all.length; at += size) out.push(filter.push(all.subarray(at, at + size)));
    expect(Buffer.concat(out).equals(expected)).toBe(true);
  }
  // Bytes that are not HTTP/2 go on as they are.
  const other = new SettingsAckFilter();
  expect(other.push(Buffer.from("hello")).toString()).toBe("hello");
  expect(other.push(ack).equals(ack)).toBe(true);
});
