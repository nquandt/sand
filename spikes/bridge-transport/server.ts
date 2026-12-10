/**
 * The test server of spikes 0.4 (sse-ingress) and 0.5 (bridge-transport).
 * It uses only Bun, so it runs from a public Bun image with no build.
 *
 * Paths (each also under the prefix /bridge, so that a proxy rule for "/bridge/*" matches):
 *   GET  /healthz                 200 "ok"
 *   GET  /sse?seconds=N&everyMs=M  text/event-stream. A "tick" event each M ms (default 1000),
 *                                  "event: heartbeat" each 15 s, then the server ends the stream after N s.
 *   GET  /ws?seconds=N&everyMs=M   WebSocket. The server sends a tick each M ms and echoes each message.
 *   POST /events                   Reads the full body. Answers {ok, bytes}.
 * Each answer tells if the request had an Authorization header ("auth": true/false). It never shows the value.
 */
const port = Number(process.env.PORT ?? 8080);
const heartbeatMs = Number(process.env.HEARTBEAT_MS ?? 15_000);

type WsData = { seconds: number; everyMs: number; auth: boolean; timers: Timer[] };

function strip(path: string): string {
  return path.startsWith("/bridge/") ? path.slice("/bridge".length) : path;
}

function numberParam(url: URL, name: string, fallback: number): number {
  const value = Number(url.searchParams.get(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const server = Bun.serve<WsData, never>({
  port,
  hostname: "0.0.0.0",
  idleTimeout: 0,
  async fetch(request, server) {
    const url = new URL(request.url);
    const path = strip(url.pathname);
    const auth = request.headers.has("authorization");
    const seconds = numberParam(url, "seconds", 300);
    const everyMs = numberParam(url, "everyMs", 1000);
    console.log(`${new Date().toISOString()} ${request.method} ${url.pathname} auth=${auth} upgrade=${request.headers.get("upgrade") ?? "-"}`);

    if (path === "/healthz") return new Response("ok");

    if (path === "/ws") {
      if (server.upgrade(request, { data: { seconds, everyMs, auth, timers: [] } })) return undefined;
      return Response.json({ error: "no websocket upgrade", auth, upgrade: request.headers.get("upgrade") }, { status: 426 });
    }

    if (path === "/events" && request.method === "POST") {
      const body = await request.arrayBuffer();
      return Response.json({ ok: true, bytes: body.byteLength, auth });
    }

    if (path === "/sse") {
      const started = Date.now();
      // heartbeatMs in the query replaces HEARTBEAT_MS. A large value makes an idle stream (spike 0.4).
      const heartbeatEvery = numberParam(url, "heartbeatMs", heartbeatMs);
      let n = 0;
      const encoder = new TextEncoder();
      const timers: Timer[] = [];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (text: string) => {
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              for (const timer of timers) clearInterval(timer);
            }
          };
          send(`: open auth=${auth}\n\n`);
          timers.push(setInterval(() => send(`id: ${++n}\nevent: tick\ndata: ${JSON.stringify({ n, t: Date.now() })}\n\n`), everyMs));
          timers.push(setInterval(() => send(`event: heartbeat\ndata: ${JSON.stringify({ t: Date.now() })}\n\n`), heartbeatEvery));
          timers.push(
            setTimeout(() => {
              send(`event: end\ndata: ${JSON.stringify({ n, t: Date.now(), seconds: (Date.now() - started) / 1000 })}\n\n`);
              for (const timer of timers) clearInterval(timer);
              controller.close();
            }, seconds * 1000),
          );
        },
        cancel() {
          for (const timer of timers) clearInterval(timer);
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        },
      });
    }

    return Response.json({ error: "not found", path: url.pathname }, { status: 404 });
  },
  websocket: {
    open(ws) {
      let n = 0;
      ws.send(JSON.stringify({ type: "open", auth: ws.data.auth, t: Date.now() }));
      ws.data.timers.push(setInterval(() => ws.send(JSON.stringify({ type: "tick", n: ++n, t: Date.now() })), ws.data.everyMs));
      ws.data.timers.push(
        setTimeout(() => {
          ws.send(JSON.stringify({ type: "end", n, t: Date.now() }));
          ws.close(1000, "done");
        }, ws.data.seconds * 1000),
      );
    },
    message(ws, message) {
      ws.send(JSON.stringify({ type: "echo", t: Date.now(), message: String(message) }));
    },
    close(ws) {
      for (const timer of ws.data.timers) clearInterval(timer);
    },
  },
});

console.log(`spike server: listening on port ${server.port}`);
