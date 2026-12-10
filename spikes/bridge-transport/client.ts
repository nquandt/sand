/**
 * The test client of spikes 0.4 and 0.5. It connects to server.ts (directly, through an ingress,
 * or through an egress proxy) and measures if the events arrive at once, and how long the connection stays.
 *
 *   bun client.ts --url <base> --mode sse|ws|post [--seconds N] [--every-ms M] [--path /bridge/sse]
 *                 [--heartbeat-ms H] [--header "Name: value"]... [--label text]
 *
 * "lag" of an event = (arrival - first arrival) - (server time - first server time).
 * A buffer in a proxy makes a large lag. The clocks of the two computers do not need to agree.
 * The last line of the output is one JSON summary.
 */
const args = process.argv.slice(2);
function option(name: string, fallback?: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const headers: Record<string, string> = {};
args.forEach((value, index) => {
  if (value === "--header") {
    const text = args[index + 1] ?? "";
    const colon = text.indexOf(":");
    if (colon > 0) headers[text.slice(0, colon).trim()] = text.slice(colon + 1).trim();
  }
});

const base = (option("url") ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
const mode = option("mode", "sse")!;
const seconds = Number(option("seconds", "300"));
const everyMs = Number(option("every-ms", "1000"));
const label = option("label", "");
const started = Date.now();

interface Summary {
  label: string | undefined;
  mode: string;
  url: string;
  status?: number;
  auth?: boolean;
  events: number;
  heartbeats: number;
  endReceived: boolean;
  closedAfterSeconds: number;
  maxLagMs: number;
  p95LagMs: number;
  maxGapMs: number;
  echoRttP50Ms?: number;
  echoRttMaxMs?: number;
  closeCode?: number;
  closeReason?: string;
  error?: string;
}

const summary: Summary = {
  label,
  mode,
  url: "",
  events: 0,
  heartbeats: 0,
  endReceived: false,
  closedAfterSeconds: 0,
  maxLagMs: 0,
  p95LagMs: 0,
  maxGapMs: 0,
};
const lags: number[] = [];
let first: { arrival: number; t: number } | null = null;
let lastArrival = 0;

function tick(t: number): void {
  const arrival = Date.now();
  summary.events++;
  if (!first) first = { arrival, t };
  const lag = arrival - first.arrival - (t - first.t);
  lags.push(lag);
  if (lastArrival) summary.maxGapMs = Math.max(summary.maxGapMs, arrival - lastArrival);
  lastArrival = arrival;
  summary.maxLagMs = Math.max(summary.maxLagMs, lag);
  if (summary.events % 30 === 0) {
    console.log(`${((arrival - started) / 1000).toFixed(0)} s: ${summary.events} events, lag ${lag} ms, max lag ${summary.maxLagMs} ms`);
  }
}

function finish(): never {
  summary.closedAfterSeconds = Math.round((Date.now() - started) / 100) / 10;
  const sorted = [...lags].sort((a, b) => a - b);
  summary.p95LagMs = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  console.log(JSON.stringify(summary));
  process.exit(0);
}

async function sse(): Promise<void> {
  const heartbeat = option("heartbeat-ms");
  const url = `${base}${option("path", "/bridge/sse")}?seconds=${seconds}&everyMs=${everyMs}${heartbeat ? `&heartbeatMs=${heartbeat}` : ""}`;
  summary.url = url;
  const response = await fetch(url, { headers: { accept: "text/event-stream", ...headers } });
  summary.status = response.status;
  if (!response.ok || !response.body) {
    summary.error = (await response.text()).slice(0, 300);
    return finish();
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    let chunk: ReadableStreamReadResult<string>;
    try {
      chunk = await reader.read();
    } catch (error) {
      summary.error = error instanceof Error ? error.message : String(error);
      break;
    }
    if (chunk.done) break;
    buffer += chunk.value;
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (block.startsWith(": open")) summary.auth = block.includes("auth=true");
      if (event === "tick" && data) tick((JSON.parse(data) as { t: number }).t);
      if (event === "heartbeat") summary.heartbeats++;
      if (event === "end") summary.endReceived = true;
    }
  }
  finish();
}

async function ws(): Promise<void> {
  const url = `${base.replace(/^http/, "ws")}${option("path", "/bridge/ws")}?seconds=${seconds}&everyMs=${everyMs}`;
  summary.url = url;
  const rtts: number[] = [];
  // Bun accepts headers for a WebSocket. A browser cannot send them; the bridge is not a browser.
  const socket = new WebSocket(url, { headers } as unknown as string[]);
  let sender: Timer | undefined;
  socket.onopen = () => {
    sender = setInterval(() => socket.send(String(Date.now())), everyMs);
  };
  socket.onmessage = (message) => {
    const data = JSON.parse(String(message.data)) as { type: string; t: number; auth?: boolean; message?: string };
    if (data.type === "open") summary.auth = data.auth;
    if (data.type === "tick") tick(data.t);
    if (data.type === "end") summary.endReceived = true;
    if (data.type === "echo" && data.message) rtts.push(Date.now() - Number(data.message));
  };
  socket.onerror = (event) => {
    summary.error = (event as ErrorEvent).message ?? "websocket error";
  };
  await new Promise<void>((resolve) => {
    socket.onclose = (event) => {
      summary.closeCode = event.code;
      summary.closeReason = event.reason;
      resolve();
    };
  });
  clearInterval(sender);
  const sorted = rtts.sort((a, b) => a - b);
  summary.echoRttP50Ms = sorted[Math.floor(sorted.length / 2)];
  summary.echoRttMaxMs = sorted.at(-1);
  finish();
}

async function post(): Promise<void> {
  const url = `${base}${option("path", "/bridge/events")}`;
  summary.url = url;
  const body = new Uint8Array(Number(option("bytes", "20000")));
  const deadline = started + seconds * 1000;
  while (Date.now() < deadline) {
    const sent = Date.now();
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/octet-stream", ...headers }, body });
    summary.status = response.status;
    const answer = (await response.json().catch(() => ({}))) as { auth?: boolean; bytes?: number };
    summary.auth = answer.auth;
    if (!response.ok || answer.bytes !== body.byteLength) {
      summary.error = `status ${response.status}, bytes ${answer.bytes}`;
      break;
    }
    summary.events++;
    lags.push(Date.now() - sent);
    await Bun.sleep(everyMs);
  }
  summary.maxLagMs = Math.max(0, ...lags);
  finish();
}

if (mode === "sse") await sse();
else if (mode === "ws") await ws();
else if (mode === "post") await post();
else {
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}
