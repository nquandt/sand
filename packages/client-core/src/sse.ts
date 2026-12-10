// A reader of `text/event-stream` over fetch. The browser `EventSource` cannot send an `Authorization` header,
// thus the client reads the body itself. No DOM: the tests of the repository root use it too.
import type { WireFrame } from "./wire.ts";

/**
 * Read the frames of an SSE body and call `onFrame` for each. Returns when the body ends or the signal aborts.
 * A frame with no `data` line has `data: null`. A `data` value that is not JSON stays a string.
 */
export async function readSse(body: ReadableStream<Uint8Array>, onFrame: (frame: WireFrame) => void, signal?: AbortSignal): Promise<void> {
  const reader = body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const frame = parseBlock(block);
        if (frame) onFrame(frame);
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function parseBlock(block: string): WireFrame | undefined {
  const frame: WireFrame = { event: "message", data: null };
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "id") frame.id = value;
    else if (field === "event") frame.event = value;
    else if (field === "data") data.push(value);
  }
  if (!data.length && frame.id === undefined && frame.event === "message") return undefined;
  if (data.length) {
    const text = data.join("\n");
    try {
      frame.data = JSON.parse(text);
    } catch {
      frame.data = text;
    }
  }
  return frame;
}
