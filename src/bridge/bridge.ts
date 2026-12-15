/**
 * The connection of the bridge to the control plane (docs/ui-architecture.md, section 7).
 *
 * - The commands come on one SSE stream: GET `/bridge/v1/sessions/{id}/commands`.
 * - The bridge sends its messages in batches: POST `/bridge/v1/sessions/{id}/events`. One POST at a time, in sequence.
 * - Each durable event goes into the spool first. After a new connection, the bridge sends `hello` and then the spool.
 * - A `prompt.start` with a known prompt ID gets `ok` and does nothing (the control plane sends the prompt in progress again).
 * - E8a: `park` checkpoints and stops the harness of a turn that waits for answers; `prompt.resume` runs its continuation
 *   once for each command ID (docs/elicitation.md, section 3.5).
 * - 401, 403, 404, 410: the bridge stops. A 409 is transient; a superseded stream gets an explicit `superseded` frame and stops cleanly.
 * - Except a 401 `egress_ticket_replaced` (EGRESS_TICKET_REPLACED): the egress rules of the sandbox changed and its egress
 *   still sent the ticket before them. The bridge connects again (the spool stays) while such answers came for less
 *   than the reconnect window; a success ends that window.
 * - The durable event spool holds at most 64 MiB of unacknowledged events; a full spool stops the bridge and harness.
 */
import type { BridgeDown, BridgeUp, NativeHandle, RestorePlan } from "../contract/session.ts";
import { BRIDGE_FEATURE_PARK, EGRESS_TICKET_REPLACED } from "../contract/types.ts";
import type { AdapterSink, ChatAdapter, Draft, TaggedEvent } from "./adapter.ts";
import { writeBody } from "./restore.ts";
import type { Spool, SpoolEntry } from "./spool.ts";

export type Fetch = (request: Request) => Promise<Response>;
function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal, onLate?: (value: T) => void): Promise<T> {
  const { promise: result, resolve, reject } = Promise.withResolvers<T>();
  let settled = false;
  const onAbort = () => {
    if (settled) return;
    settled = true;
    signal.removeEventListener("abort", onAbort);
    void promise.then((value) => {
      if (onLate) onLate(value);
    }, () => {});
    reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
  };
  if (signal.aborted) {
    onAbort();
    return result;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  promise.then(
    (value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    },
    (error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(error);
    },
  );
  return result;
}

function cancelResponse(response: Response): void {
  void response.body?.cancel().catch(() => {});
}


export interface BridgeOptions {
  /** The address of the control plane, or of the egress proxy that adds the token. */
  baseUrl: string;
  /** The sandbox token, or null: the egress proxy adds it. */
  token: string | null;
  sessionId: string;
  spool: Spool;
  fetch?: Fetch;
  log?: (line: string) => void;
  heartbeatMs?: number;
  staleMs?: number;
  /** 0.9.11: stop retrying and exit cleanly after this long without a connection. Default: 15 minutes. */
  reconnectLimitMs?: number;
  /** The wait before a new connection: the first value, then double, up to the second value. */
  retryMs?: [number, number];
  /**
   * 0.9.6: the keys of the repositories in the workspace folders. The bridge puts them in `hello`, and sends them
   * again at the end of a turn when they changed (R13). A failure sends none.
   */
  repos?: () => Promise<string[]>;
  /** The release of this bridge program (a bridge from the control plane), or null: the bridge of the image. */
  bridgeVersion?: string | null;
  /** The image recipe of the sandbox ("/etc/sand-image"), or null: not known. */
  image?: string | null;
  /** The copy of the native files outside the sandbox (docs/session-state.md). It syncs at each turn end. */
  mirror?: { sync(): Promise<void> };
  /** With a mirror: sync at this interval when events came after the last sync. Default: 60 seconds. */
  mirrorMs?: number;
  /**
   * The checkpoints (docs/session-state.md, section 3). The bridge takes one at each turn end, on the `checkpoint`
   * command, and during a long turn at the first point with no tool in progress after `checkpointMs`.
   */
  checkpointer?: { run(): Promise<{ id: string; at: string } | null>; readonly busy: boolean; readonly enabled: boolean; lastAt: number };
  /** The interval for a checkpoint during a long turn. Default: 5 minutes. */
  checkpointMs?: number;
  /** The check interval of the checkpoint timer. Default: 15 seconds. */
  checkpointCheckMs?: number;
}

/** The bridge stops: the control plane refused it. */
export class BridgeRefused extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const BATCH = 500;

/** True: the body of an answer is the error `egress_ticket_replaced` of the control plane. */
function ticketReplaced(text: string): boolean {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  const error = body && typeof body === "object" && "error" in body ? body.error : null;
  return !!error && typeof error === "object" && "code" in error && error.code === EGRESS_TICKET_REPLACED;
}

export class Bridge implements AdapterSink {
  adapter!: ChatAdapter;
  private readonly fetch: Fetch;
  private readonly log: (line: string) => void;
  /** Messages that are not durable events: hello, drafts, command results, heartbeats. */
  private outbox: BridgeUp[] = [];
  /** The highest `bridgeSeq` that went out on this connection. */
  private sentSeq = 0;
  private connected = false;
  private posting = false;
  /** The waiters for the end of the POST that runs now (`drain`). */
  private readonly posted: (() => void)[] = [];
  private abort: AbortController | null = null;
  private stopped = false;
  /** Why the bridge stopped itself (a refusal of the control plane), for the turn that the stop ends. */
  stopReason: string | null = null;
  private work: Promise<unknown> = Promise.resolve();
  private lastFrame = 0;
  private wakeRun: (() => void) | null = null;
  /** Events came after the last sync of the mirror. */
  private mirrorDirty = false;
  /** A turn runs, and the tools that run now (by item ID). */
  private turnActive = false;
  private readonly runningTools = new Set<string>();
  /** The time when the turn started, or the time of the last checkpoint in this turn. */
  private turnCheckpointFrom = 0;
  /** The control plane accepts the `repos` message (its `welcome` says so). */
  private reposAccepted = false;
  /** The repository list that the control plane has from this connection (JSON), or null: none sent. */
  private reposSent: string | null = null;
  /** The discovery of the turn end, while it runs. */
  private reposRun: Promise<void> | null = null;
  /** The time of the first `egress_ticket_replaced` since the last request that the control plane accepted, or null. */
  private replacedSince: number | null = null;

  constructor(private readonly options: BridgeOptions) {
    this.fetch = options.fetch ?? ((request) => fetch(request));
    this.log = options.log ?? ((line) => process.stderr.write(`sand-bridge: ${line}\n`));
  }

  // ------------------------------------------------------------ the sink of the adapter

  events(events: TaggedEvent[]): void {
    let added: SpoolEntry[];
    try {
      added = this.options.spool.add(events);
    } catch (error) {
      this.log(`cannot buffer harness events; stopping the bridge: ${error instanceof Error ? error.message : String(error)}`);
      this.stop();
      return;
    }
    if (added.some((entry) => entry.event.type === "native.changed")) this.options.spool.process = this.adapter.processNumber;
    let turnEnded = false;
    for (const { event } of added) {
      if (event.type === "turn.started") {
        if (!this.turnActive) this.turnCheckpointFrom = Date.now();
        this.turnActive = true;
      } else if (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.canceled") {
        this.turnActive = false;
        this.runningTools.clear();
        turnEnded = true;
      } else if (event.type === "turn.parked") {
        // E8a: the park took its checkpoint before the stop; the next turn is the continuation.
        this.turnActive = false;
        this.runningTools.clear();
      } else if (event.type === "item.upsert" && event.item.kind === "tool_call") {
        if (event.item.status === "running") this.runningTools.add(event.item.id);
        else this.runningTools.delete(event.item.id);
      }
    }
    // The agent can have cloned a repository in this turn: report the list again if it changed (display only).
    if (turnEnded) void this.reportRepos();
    if (this.options.checkpointer?.enabled && added.length) {
      // A checkpoint syncs the mirror first.
      if (turnEnded) void this.checkpoint("turn end").catch(() => {});
      else this.mirrorDirty = true;
    } else if (this.options.mirror && added.length) {
      // The end of a turn is a settled point: the harness wrote the turn to its native files.
      if (added.some((entry) => ["turn.completed", "turn.failed", "turn.canceled"].includes(entry.event.type))) this.syncMirror();
      else this.mirrorDirty = true;
    }
    void this.pump();
  }

  draft(draft: Draft): void {
    // A draft is not durable. With no connection, the bridge drops it: the full text comes in the item later.
    if (!this.connected) return;
    this.outbox = this.outbox.filter((m) => !(m.type === "draft" && m.itemId === draft.itemId));
    this.outbox.push({ type: "draft", itemId: draft.itemId, kind: draft.kind, text: draft.text, ...(draft.promptId ? { promptId: draft.promptId } : {}) });
    void this.pump();
  }

  /**
   * Send the repositories of the workspace again, at the end of a turn, when the list changed (R13,
   * docs/repositories-design.md, section 4). Only to a control plane that accepts the `repos` message. One discovery
   * at a time; the answer is the end of the discovery (for tests).
   */
  reportRepos(): Promise<void> {
    if (!this.reposAccepted || !this.options.repos) return Promise.resolve();
    if (this.reposRun) return this.reposRun;
    const signal = this.abort?.signal;
    if (!signal || signal.aborted) return Promise.resolve();
    const read = this.options.repos;
    this.reposRun = (async () => {
      try {
        const repos = await waitForAbort(read().catch(() => null), signal);
        if (!repos || !this.connected || !this.reposAccepted) return;
        const text = JSON.stringify(repos);
        if (text === this.reposSent) return;
        this.reposSent = text;
        this.outbox = this.outbox.filter((m) => m.type !== "repos");
        this.outbox.push({ type: "repos", repos });
        void this.pump(signal);
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        this.reposRun = null;
      }
    })();
    return this.reposRun;
  }

  // ------------------------------------------------------------ the run loop

  /** Connect, and reconnect with capped backoff until `stop`, refusal, or the retry window ends. */
  async run(): Promise<void> {
    const [first, max] = this.options.retryMs ?? [1_000, 30_000];
    const retryLimitMs = this.options.reconnectLimitMs ?? 15 * 60_000;
    let wait = first;
    let disconnectedAt: number | null = Date.now();
    const heartbeat = setInterval(() => {
      if (!this.connected) return;
      const staleMs = this.options.staleMs ?? 90_000;
      if (Date.now() - this.lastFrame > staleMs) {
        disconnectedAt ??= Date.now() - staleMs;
        this.log("no frame from the control plane for too long; connecting again");
        this.abort?.abort();
        return;
      }
      this.outbox.push({ type: "heartbeat" });
      void this.pump();
    }, this.options.heartbeatMs ?? 30_000);
    const mirrorTimer = setInterval(() => {
      if (this.mirrorDirty) this.syncMirror();
    }, this.options.mirrorMs ?? 60_000);
    const checkpointTimer = setInterval(() => {
      const checkpointer = this.options.checkpointer;
      if (!checkpointer?.enabled || !this.turnActive || this.runningTools.size > 0 || checkpointer.busy) return;
      const from = Math.max(this.turnCheckpointFrom, checkpointer.lastAt);
      if (Date.now() - from >= (this.options.checkpointMs ?? 5 * 60_000)) {
        this.turnCheckpointFrom = Date.now();
        void this.checkpoint("long turn").catch(() => {});
      }
    }, this.options.checkpointCheckMs ?? 15_000);
    try {
      while (!this.stopped) {
        try {
          await this.connectOnce(() => {
            // While the egress sends a replaced ticket, the POSTs fail after each welcome: the wait keeps growing.
            if (this.replacedSince === null) wait = first;
            disconnectedAt = null;
          });
        } catch (error) {
          if (error instanceof BridgeRefused) throw error;
          if (!this.stopped) this.log(`the connection failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        this.connected = false;
        if (this.stopped) break;
        disconnectedAt ??= Date.now();
        const remaining = retryLimitMs - (Date.now() - disconnectedAt);
        if (remaining <= 0) {
          this.log("the reconnect window ended; stopping");
          break;
        }
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, Math.min(wait, remaining));
        this.wakeRun = () => (clearTimeout(timer), resolve());
        await promise;
        this.wakeRun = null;
        wait = Math.min(wait * 2, max);
      }
    } finally {
      clearInterval(heartbeat);
      clearInterval(mirrorTimer);
      clearInterval(checkpointTimer);
    }
  }

  /** Copy the native files outside the sandbox now. The answer comes when the copy ends or fails. */
  syncMirror(): Promise<void> {
    if (!this.options.mirror) return Promise.resolve();
    this.mirrorDirty = false;
    return this.options.mirror.sync();
  }

  /** Take a checkpoint now. A failure goes to the log; the next checkpoint tries again. */
  async checkpoint(reason: string): Promise<{ id: string; at: string } | null> {
    const checkpointer = this.options.checkpointer;
    if (!checkpointer) return this.syncMirror().then(() => null);
    this.mirrorDirty = false;
    try {
      return await checkpointer.run();
    } catch (error) {
      this.log(`the checkpoint (${reason}) failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  /** `POST /bridge/v1/sessions/{id}/checkpoints`: commit a checkpoint manifest. */
  async postCheckpoint(manifest: unknown): Promise<{ status: number; body: unknown }> {
    const response = await this.fetch(
      new Request(this.url("checkpoints"), { method: "POST", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify(manifest) }),
    );
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // An answer without JSON: only the status counts.
    }
    return { status: response.status, body };
  }

  /**
   * `GET /bridge/v1/sessions/{id}/restore`: the restore plan. Null: the control plane has no restore (an older
   * control plane, or no session files). Other failures throw; the caller tries again.
   */
  async getRestorePlan(): Promise<RestorePlan | null> {
    const response = await this.fetch(new Request(this.url("restore"), { headers: this.headers() }));
    if (response.status === 404 || response.status === 501) return null;
    if ([401, 403, 410].includes(response.status)) {
      const text = await response.text();
      // A replaced ticket: the caller tries again (restoreSession).
      if (response.status === 401 && ticketReplaced(text)) throw new Error(`the restore plan gave 401: ${text}`);
      throw new BridgeRefused(response.status, `the control plane refused the restore: ${response.status}`);
    }
    if (response.status !== 200) throw new Error(`the restore plan gave ${response.status}`);
    // The image has no zod: the control plane makes the plan from its schema. Check only the shape.
    const plan = (await response.json()) as RestorePlan;
    if (!plan || typeof plan !== "object" || !Array.isArray(plan.toolsAfter) || (plan.checkpoint !== null && typeof plan.checkpoint?.manifest !== "object")) {
      throw new Error("the restore plan is not valid");
    }
    return plan;
  }

  /**
   * E6: `GET /bridge/v1/sessions/{id}/harness`: the settings of the session that the harness gets at its start (the
   * question route; docs/elicitation.md, section 3.4). Null: an older control plane (404), which has no such setting.
   * Other failures throw; the adapter then starts the harness as before E6.
   */
  async getHarnessSettings(): Promise<{ questions?: { route?: string } } | null> {
    const response = await this.fetch(new Request(this.url("harness"), { headers: this.headers() }));
    if (response.status === 404) return null;
    if (response.status !== 200) throw new Error(`the harness settings gave ${response.status}`);
    return (await response.json()) as { questions?: { route?: string } };
  }

  /** `GET /bridge/v1/sessions/{id}/files?key=`: write one file of the session file store to `dest`. False: no such file. */
  async getFile(key: string, dest: string): Promise<boolean> {
    const response = await this.fetch(new Request(`${this.url("files")}?key=${encodeURIComponent(key)}`, { headers: this.headers() }));
    if (response.status === 404) return false;
    if (response.status !== 200) throw new Error(`the file ${key} gave ${response.status}`);
    await writeBody(response, dest);
    return true;
  }

  /** `PUT /bridge/v1/sessions/{id}/files`: one part of a file for the session file store. */
  async putFile(key: string, offset: number, data: Uint8Array, total?: number): Promise<{ status: number; size?: number }> {
    const url = `${this.url("files")}?key=${encodeURIComponent(key)}&offset=${offset}${total !== undefined ? `&total=${total}` : ""}`;
    const response = await this.fetch(
      new Request(url, { method: "PUT", headers: this.headers({ "content-type": "application/octet-stream" }), body: data }),
    );
    let size: number | undefined;
    try {
      const body = (await response.json()) as { size?: unknown };
      if (typeof body.size === "number") size = body.size;
    } catch {
      // An answer without JSON: only the status counts.
    }
    return { status: response.status, ...(size !== undefined ? { size } : {}) };
  }

  /** Stop the connection and the run loop. */
  stop(): void {
    this.stopped = true;
    this.abort?.abort();
    this.wakeRun?.();
  }

  /** Close the connection now. The run loop connects again (a test of a network failure). */
  dropConnection(): void {
    this.abort?.abort();
  }

  /** Wait until the commands that arrived until now are done. */
  async idle(): Promise<void> {
    let last: Promise<unknown>;
    do {
      last = this.work;
      await last;
      await Bun.sleep(5);
    } while (last !== this.work);
  }

  private url(action: string): string {
    return `${this.options.baseUrl.replace(/\/+$/, "")}/bridge/v1/sessions/${encodeURIComponent(this.options.sessionId)}/${action}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}), ...extra };
  }

  /**
   * A refusal `401 egress_ticket_replaced` (src/contract/types.ts): the egress rules of the sandbox changed, and its
   * egress still sent the ticket before them. True: connect again (the spool stays), while such refusals came for less
   * than the reconnect window since the last accepted request. False: another refusal, or the window ended: stop.
   */
  private replacedRetry(status: number, text: string): boolean {
    if (status !== 401 || !ticketReplaced(text)) return false;
    const now = Date.now();
    this.replacedSince ??= now;
    if (now - this.replacedSince < (this.options.reconnectLimitMs ?? 15 * 60_000)) {
      this.log("the egress rules of the sandbox changed and the old ticket came; connecting again");
      return true;
    }
    this.log("the egress still sends a replaced ticket after the reconnect window; stopping");
    return false;
  }

  private async connectOnce(onWelcome: () => void): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    const timer = setTimeout(() => abort.abort(), this.options.staleMs ?? 90_000);
    let response: Response;
    try {
      response = await waitForAbort(
        this.fetch(new Request(this.url("commands"), { headers: this.headers({ accept: "text/event-stream" }), signal: abort.signal })),
        abort.signal,
        cancelResponse,
      );
    } finally {
      clearTimeout(timer);
    }
    if ([401, 403, 404, 410].includes(response.status)) {
      const text = await waitForAbort(response.text(), abort.signal);
      if (this.replacedRetry(response.status, text)) throw new Error(`the command stream gave 401, the egress rules of the sandbox changed: ${text}`);
      throw new BridgeRefused(response.status, `the control plane refused the bridge: ${response.status} ${text}`);
    }
    if (response.status !== 200 || !response.body) throw new Error(`the command stream gave ${response.status}`);
    this.lastFrame = Date.now();
    const reader = response.body.getReader();
    const cancelReader = () => void reader.cancel().catch(() => {});
    if (abort.signal.aborted) cancelReader();
    else abort.signal.addEventListener("abort", cancelReader, { once: true });
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await waitForAbort(reader.read(), abort.signal);
        if (done) break;
        this.lastFrame = Date.now();
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = "message";
          let data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trimStart();
          }
          if (event === "heartbeat" || !data) continue;
          const message = JSON.parse(data) as BridgeDown;
          if (message.type === "superseded") {
            this.log("this bridge was superseded by a newer connection; stopping");
            this.stop();
            break;
          }
          if (message.type === "welcome") {
            onWelcome();
            this.reposAccepted = message.repos === true;
            await this.welcome(message.ackedBridgeSeq, abort.signal);
          } else {
            this.command(message);
          }
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error;
    } finally {
      abort.signal.removeEventListener("abort", cancelReader);
      this.connected = false;
    }
  }

  private async welcome(acked: number, signal: AbortSignal): Promise<void> {
    const spool = this.options.spool;
    // A new spool (a restore into a new sandbox) continues after the number that the control plane has.
    spool.adopt(acked);
    spool.ack(acked);
    this.sentSeq = spool.acked;
    // The outbox of an old connection: drafts are old, heartbeats are of no use. Keep the command results.
    this.outbox = this.outbox.filter((m) => m.type === "command.result");
    const native: NativeHandle | undefined = this.adapter.native() ?? spool.native;
    const reposPromise = this.options.repos?.().catch(() => [] as string[]);
    const repos = reposPromise ? await waitForAbort(reposPromise, signal) : [];
    // The hello sends a list only when it has keys; with none, the control plane keeps what it has.
    this.reposSent = repos.length > 0 ? JSON.stringify(repos) : null;
    this.outbox.unshift({
      type: "hello",
      harness: this.adapter.harness,
      process: this.adapter.processNumber,
      ...(this.adapter.harnessVersion ? { harnessVersion: this.adapter.harnessVersion } : {}),
      capabilities: this.adapter.capabilities,
      ...(native ? { native } : {}),
      ...(repos.length > 0 ? { repos } : {}),
      ...(this.options.bridgeVersion ? { bridgeVersion: this.options.bridgeVersion } : {}),
      ...(this.options.image ? { image: this.options.image } : {}),
      // E8a: a park needs the checkpoint of the workspace (docs/elicitation.md, section 3.5).
      ...(this.adapter.park && this.options.checkpointer ? { features: [BRIDGE_FEATURE_PARK] } : {}),
      resumeFromBridgeSeq: spool.acked,
    });
    this.connected = true;
    this.log(`connected; ${spool.entries.length} events in the spool`);
    await this.pump(signal);
  }

  /** Send the outbox and the events of the spool that did not go out, one POST at a time. */
  private async pump(signal = this.abort?.signal): Promise<void> {
    if (this.posting || !this.connected || !signal || signal.aborted) return;
    this.posting = true;
    try {
      while (this.connected && !signal.aborted) {
        const spool = this.options.spool;
        const control = this.outbox.splice(0, BATCH);
        const events = spool.entries.filter((entry) => entry.bridgeSeq > this.sentSeq).slice(0, BATCH - control.length);
        if (!control.length && !events.length) break;
        // The hello goes first; the events go before the command results, thus a result never comes before its events.
        const hello = control.filter((m) => m.type === "hello");
        const rest = control.filter((m) => m.type !== "hello");
        const messages: BridgeUp[] = [...hello, ...events.map((entry) => ({ type: "event" as const, ...entry })), ...rest];
        let response: Response;
        try {
          response = await waitForAbort(
            this.fetch(
              new Request(this.url("events"), {
                method: "POST",
                headers: this.headers({ "content-type": "application/json" }),
                body: JSON.stringify({ messages }),
                signal,
              }),
            ),
            signal,
            cancelResponse,
          );
        } catch (error) {
          this.outbox.unshift(...rest.filter((m) => m.type === "command.result"));
          if (!signal.aborted) {
            this.log(`a POST failed: ${error instanceof Error ? error.message : String(error)}`);
            if (this.abort?.signal === signal) this.abort.abort();
          }
          break;
        }
        if (signal.aborted) {
          this.outbox.unshift(...rest.filter((m) => m.type === "command.result"));
          cancelResponse(response);
          break;
        }
        if (response.status !== 200) {
          let text: string;
          try {
            text = await waitForAbort(response.text(), signal);
          } catch (error) {
            this.outbox.unshift(...rest.filter((m) => m.type === "command.result"));
            if (!signal.aborted) throw error;
            break;
          }
          this.outbox.unshift(...rest.filter((m) => m.type === "command.result"));
          this.log(`a POST gave ${response.status}: ${text}`);
          if ([401, 403, 404, 410].includes(response.status) && !this.replacedRetry(response.status, text)) {
            this.stopReason = `the bridge stopped: the control plane refused it (${response.status} ${text.slice(0, 300)})`;
            this.stop();
          } else if (this.abort?.signal === signal) this.abort.abort();
          break;
        }
        this.replacedSince = null;
        if (events.length) this.sentSeq = Math.max(this.sentSeq, events.at(-1)!.bridgeSeq);
        let answer: { ackedBridgeSeq?: number };
        try {
          answer = (await waitForAbort(response.json(), signal)) as { ackedBridgeSeq?: number };
        } catch (error) {
          if (!signal.aborted) throw error;
          this.outbox.unshift(...rest.filter((m) => m.type === "command.result"));
          break;
        }
        if (typeof answer.ackedBridgeSeq === "number") spool.ack(answer.ackedBridgeSeq);
      }
    } finally {
      this.posting = false;
      for (const resolve of this.posted.splice(0)) resolve();
    }
    // A message can come while the last POST runs.
    if (this.connected && (this.outbox.length || this.options.spool.entries.some((e) => e.bridgeSeq > this.sentSeq))) void this.pump(signal);
  }

  /**
   * Send the outbox before the bridge stops: also after the POST that runs now (`pump` returns at once then). E8a: the
   * control plane sends `shutdown` while the POST with the result of `park` still runs, and waits for this result.
   */
  private async drain(): Promise<void> {
    for (let attempt = 0; attempt < 3 && this.connected && (this.posting || this.outbox.length); attempt++) {
      if (!this.posting) {
        await this.pump();
        continue;
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      this.posted.push(resolve);
      await promise;
    }
  }

  private result(commandId: string, ok: boolean, error?: string): void {
    this.outbox.push({ type: "command.result", commandId, ok, ...(error ? { error } : {}) });
    void this.pump();
  }

  private command(message: BridgeDown): void {
    if (message.type === "ack") {
      this.options.spool.ack(message.bridgeSeq);
      return;
    }
    // The commands run in the sequence that they came in.
    this.work = this.work.then(() => this.handle(message)).catch((error) => {
      const commandId = (message as { commandId?: string }).commandId;
      this.log(`the command ${message.type} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (commandId) this.result(commandId, false, error instanceof Error ? error.message : String(error));
    });
  }

  private async handle(message: BridgeDown): Promise<void> {
    const spool = this.options.spool;
    switch (message.type) {
      case "prompt.start":
      case "prompt.steer":
      case "prompt.resume": {
        // E8a: the continuation has the ID of a prompt that the bridge knows; its command ID runs one time.
        const key = message.type === "prompt.resume" ? `resume:${message.commandId}` : message.promptId;
        if (spool.knows(key)) return this.result(message.commandId, true);
        spool.remember(key);
        // A later `prompt.start` of the parked prompt (a new spool after a restore) must not run its first text again.
        if (key !== message.promptId) spool.remember(message.promptId);
        // After a restore, the first prompt tells the agent what changed (docs/session-state.md, section 5).
        const note = spool.restore.note;
        const text = note ? `${note}\n\n${message.content}` : message.content;
        await this.adapter.prompt({ commandId: message.commandId, promptId: message.promptId, text, delivery: message.type === "prompt.steer" ? "steer" : "queue" });
        if (note) spool.takeRestoreNote();
        spool.process = this.adapter.processNumber;
        return this.result(message.commandId, true);
      }
      case "park": {
        const checkpointer = this.options.checkpointer;
        if (!this.adapter.park || !checkpointer?.enabled) return this.result(message.commandId, false, "this bridge cannot park");
        // The one exception to "no running tool": the tool calls of the requests wait for the answers.
        await this.adapter.park(message.requestIds, async () => {
          if (!(await this.checkpoint("park"))) throw new Error("the control plane keeps no session files");
        });
        return this.result(message.commandId, true);
      }
      case "turn.interrupt":
        await this.adapter.interrupt(message.commandId);
        return this.result(message.commandId, true);
      case "request.resolve":
        await this.adapter.answer(message.requestId, message.resolution);
        return this.result(message.commandId, true);
      case "configure":
        await this.adapter.configure({ model: message.model, mode: message.mode, thinking: message.thinking, approvalMode: message.approvalMode });
        return this.result(message.commandId, true);
      case "checkpoint": {
        if (!this.options.checkpointer?.enabled) return this.result(message.commandId, false, "this bridge keeps no checkpoints");
        const saved = await this.checkpoint("command");
        return saved ? this.result(message.commandId, true) : this.result(message.commandId, false, "the control plane keeps no session files");
      }
      case "shutdown":
        this.log(`shutdown: ${message.reason}`);
        await this.adapter.stop();
        this.result(message.commandId, true);
        await this.drain();
        this.stop();
        return;
      default:
        return;
    }
  }
}
