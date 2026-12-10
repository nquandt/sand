/**
 * The hub sends the changes of the sessions to the open streams, in memory (docs/ui-architecture.md, section 9).
 * This is correct only with one copy of the control plane. Preview.
 *
 * - A session stream gets a signal for each new durable event (it reads the events from the store),
 *   each draft, and each status change.
 * - A list stream gets `session.changed` for the sessions of one person.
 * - A bridge stream gets the commands of one session. A session has one bridge stream: a new one closes the old one.
 */
import type { Attention, BridgeDown, SessionStatus } from "../../contract/session.ts";

export type SessionSignal =
  | { kind: "events"; lastSeq: number }
  | { kind: "draft"; promptId: string | null; itemId: string; itemKind: "assistant_message" | "reasoning"; text: string }
  | { kind: "status"; status: SessionStatus; attention: Attention; statusVersion: number };

export interface ListSignal {
  id: string;
  /** The labels of the session, for the `?label=` filter of the list stream. Not there: the session has none. */
  labels?: Record<string, string>;
  status: SessionStatus;
  attention: Attention;
  statusVersion: number;
  lastSeq: number;
}

interface BridgeChannel {
  send: (message: BridgeDown) => void;
  close: () => void;
}

type Draft = Extract<SessionSignal, { kind: "draft" }>;
const estimatedDraftBytes = (draft: Draft) =>
  (draft.text.length + draft.itemId.length + (draft.promptId?.length ?? 0)) * 2 + 128;


/** Limit ephemeral drafts retained for a reconnecting client: at most 64 items and 256 KiB estimated per session. */
const MAX_DRAFTS_PER_SESSION = 64;
const MAX_DRAFT_BYTES_PER_SESSION = 256 * 1024;
/** A slow or unread client cannot retain an unbounded queue of SSE frames. */
const MAX_SSE_QUEUE_BYTES = 1024 * 1024;
/** Bound estimated draft data and session metadata left by interrupted turns. */
const MAX_DRAFT_BYTES = 2 * 1024 * 1024;
const MAX_DRAFT_SESSIONS = 128;



export class Hub {
  private readonly sessions = new Map<string, Set<(signal: SessionSignal) => void>>();
  private readonly lists = new Map<string, Set<(signal: ListSignal) => void>>();
  private readonly bridges = new Map<string, BridgeChannel>();
  /** Latest draft per item, in insertion order, with a byte budget per session. */
  private readonly drafts = new Map<string, { items: Map<string, Draft>; bytes: number }>();
  /** The estimated UTF-16 bytes retained in `drafts`. */
  private draftBytes = 0;


  onSession(sessionId: string, listener: (signal: SessionSignal) => void): () => void {
    return add(this.sessions, sessionId, listener);
  }

  onList(userId: string, listener: (signal: ListSignal) => void): () => void {
    return add(this.lists, userId, listener);
  }

  emitSession(sessionId: string, signal: SessionSignal): void {
    if (signal.kind === "draft") {
      const drafts = this.drafts.get(sessionId) ?? { items: new Map<string, Draft>(), bytes: 0 };
      if (this.drafts.has(sessionId)) this.draftBytes -= drafts.bytes;
      const previous = drafts.items.get(signal.itemId);
      if (previous) {
        drafts.items.delete(signal.itemId);
        drafts.bytes -= estimatedDraftBytes(previous);

      }
      const bytes = estimatedDraftBytes(signal);

      if (bytes <= MAX_DRAFT_BYTES_PER_SESSION) {
        while (drafts.items.size >= MAX_DRAFTS_PER_SESSION || drafts.bytes + bytes > MAX_DRAFT_BYTES_PER_SESSION) {
          const oldest = drafts.items.entries().next().value as [string, Draft] | undefined;
          if (!oldest) break;
          drafts.items.delete(oldest[0]);
          drafts.bytes -= estimatedDraftBytes(oldest[1]);

        }
        drafts.items.set(signal.itemId, signal);
        drafts.bytes += bytes;
      }
      if (drafts.items.size) {
        this.drafts.delete(sessionId);
        this.drafts.set(sessionId, drafts);
        this.draftBytes += drafts.bytes;
        while (this.draftBytes > MAX_DRAFT_BYTES || this.drafts.size > MAX_DRAFT_SESSIONS) {

          const oldest = this.drafts.entries().next().value as [string, { items: Map<string, Draft>; bytes: number }] | undefined;
          if (!oldest) break;
          this.drafts.delete(oldest[0]);
          this.draftBytes -= oldest[1].bytes;
        }
      } else {
        this.drafts.delete(sessionId);
      }
    }
    for (const listener of this.sessions.get(sessionId) ?? []) listener(signal);
  }


  emitList(userId: string, signal: ListSignal): void {
    for (const listener of this.lists.get(userId) ?? []) listener(signal);
  }

  /** The drafts of a session that have no durable item yet. */
  draftsOf(sessionId: string): Draft[] {
    const drafts = this.drafts.get(sessionId);
    if (!drafts) return [];
    this.drafts.delete(sessionId);
    this.drafts.set(sessionId, drafts);
    return [...drafts.items.values()];
  }


  /** A durable item replaces its draft. A turn end removes all drafts. */
  clearDrafts(sessionId: string, itemIds?: string[]): void {
    const drafts = this.drafts.get(sessionId);
    if (!drafts) return;
    this.draftBytes -= drafts.bytes;
    if (!itemIds) {
      this.drafts.delete(sessionId);
      return;
    }
    for (const id of itemIds) {
      const draft = drafts.items.get(id);
      if (!draft) continue;
      drafts.items.delete(id);
      drafts.bytes -= estimatedDraftBytes(draft);
    }
    if (!drafts.items.size) {
      this.drafts.delete(sessionId);
      return;
    }
    this.drafts.delete(sessionId);
    this.drafts.set(sessionId, drafts);
    this.draftBytes += drafts.bytes;
  }

  /** Attach the bridge stream of a session. The newest stream wins; the previous one gets a final superseded frame. */
  attachBridge(sessionId: string, channel: BridgeChannel): () => void {
    const old = this.bridges.get(sessionId);
    this.bridges.set(sessionId, channel);
    if (old) {
      old.send({ type: "superseded" });
      old.close();
    }
    return () => {
      if (this.bridges.get(sessionId) === channel) this.bridges.delete(sessionId);
    };
  }

  /** End the bridge stream of a session (its sandbox or its service changed). The bridge can connect again. */
  closeBridge(sessionId: string): void {
    const channel = this.bridges.get(sessionId);
    if (!channel) return;
    this.bridges.delete(sessionId);
    channel.close();
  }

  hasBridge(sessionId: string): boolean {
    return this.bridges.has(sessionId);
  }

  /** False: no bridge is connected. The command is not kept. */
  sendBridge(sessionId: string, message: BridgeDown): boolean {
    const channel = this.bridges.get(sessionId);
    if (!channel) return false;
    channel.send(message);
    return true;
  }
}

function add<T>(map: Map<string, Set<(value: T) => void>>, key: string, listener: (value: T) => void): () => void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && map.get(key) === set) map.delete(key);
  };
}

/** One frame of a `text/event-stream`. */
export interface SseFrame {
  id?: number;
  event: string;
  data: unknown;
}

/**
 * A `text/event-stream` response. `start` gets `send` and `close`, and gives back a function that the stream
 * calls when it closes. The stream sends `heartbeat` at each interval.
 */
export function sseResponse(
  start: (send: (frame: SseFrame) => void, close: () => void) => () => void,
  heartbeatMs: number,
): Response {
  const encoder = new TextEncoder();
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        stop?.();
        try {
          controller.close();
        } catch {
          // The client closed the stream first.
        }
      };
      const send = (frame: SseFrame) => {
        if (closed) return;
        const id = frame.id === undefined ? "" : `id: ${frame.id}\n`;
        const text = `${id}event: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`;
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes > MAX_SSE_QUEUE_BYTES || (controller.desiredSize ?? 0) < bytes) {
          finish();
          return;
        }
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          finish();
        }
      };
      timer = setInterval(() => send({ event: "heartbeat", data: {} }), heartbeatMs);
      stop = start(send, finish);
      if (closed) stop();
    },
    cancel() {
      closed = true;
      clearInterval(timer);
      stop?.();
    },
  }, { highWaterMark: MAX_SSE_QUEUE_BYTES, size: (chunk) => chunk?.byteLength ?? 0 });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      // A proxy such as nginx must not keep the frames in a buffer.
      "x-accel-buffering": "no",
    },
  });
}
