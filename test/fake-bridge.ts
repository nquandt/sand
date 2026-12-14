/**
 * A fake bridge for the tests of the session paths (docs/ui-plan.md, phase 1, step 6).
 * It does what section 7 of docs/ui-architecture.md tells a bridge to do: a spool with `bridgeSeq`, `hello` with
 * the last ack, the spool again after a new connection, and one end event for each turn. A script gives the
 * adapter events of each prompt. The script can play a recorded fixture.
 */
import type { AdapterEvent, BridgeDown, BridgeUp } from "../src/contract/session.ts";
import { Changes } from "./changes.ts";

export type Fetch = (request: Request) => Promise<Response>;

export interface SseMessage {
  id?: string;
  event: string;
  data: any;
}

/** Read a `text/event-stream` body and call `onFrame` for each frame. Returns when the stream ends. */
export async function readSse(response: Response, onFrame: (frame: SseMessage) => void, signal?: AbortSignal): Promise<void> {
  const reader = response.body!.getReader();
  // A test calls the fetch handler with no network, thus an abort must cancel the body, as a closed connection does.
  signal?.addEventListener("abort", () => void reader.cancel().catch(() => {}));
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const frame: SseMessage = { event: "message", data: null };
        for (const line of block.split("\n")) {
          const colon = line.indexOf(":");
          const field = line.slice(0, colon);
          const value = line.slice(colon + 1).trimStart();
          if (field === "id") frame.id = value;
          else if (field === "event") frame.event = value;
          else if (field === "data") frame.data = JSON.parse(value);
        }
        onFrame(frame);
      }
    }
  } catch {
    // The test closed the stream.
  }
}

/** The script of one prompt: the events after `turn.started` and before the end event. Default: one answer. */
export type Script = (prompt: { promptId: string; content: string }, bridge: FakeBridge) => Promise<AdapterEvent[] | void> | AdapterEvent[] | void;

export class FakeBridge {
  processNumber = 1;
  /** The events that the control plane did not acknowledge. A new bridge can take them (a restart). */
  spool: { bridgeSeq: number; promptId?: string; event: AdapterEvent }[] = [];
  bridgeSeq = 0;
  acked = 0;
  readonly commands: BridgeDown[] = [];
  /** The `configure` commands, in sequence. */
  readonly configured: Extract<BridgeDown, { type: "configure" }>[] = [];
  approvalModeError: string | undefined;
  /** The prompts that this bridge started. A second `prompt.start` with the same ID does nothing. */
  readonly known = new Set<string>();
  /** True: the POST of events does not go out (the network failed). The events stay in the spool. */
  offline = false;
  /** True: a `prompt.start` runs no script. The test sends the events itself (a replay of a recording). */
  manual = false;
  /** True when a newer connection superseded this stream. */
  superseded = false;
  /** More fields of `hello` (for example bridgeVersion and image). */
  helloExtra: Record<string, unknown> = {};
  /** E8a: the prompt of the last `prompt.start` or `prompt.resume` (a park stops its turn). */
  activePrompt: string | undefined;
  /** E8a: the park waits for this promise, then refuses with this error when it is set (no `turn.parked`). */
  parkGate: Promise<void> | undefined;
  parkRefusal: string | undefined;
  /** E8a: the events that the stop of the harness sends before `turn.parked` (a request that closed meanwhile). */
  parkStopEvents: AdapterEvent[] = [];
  /** True: `shutdown` stops the bridge after the result, as sand-bridge does. */
  stopOnShutdown = false;
  /** Bumped at each command that arrives or is done, and after each POST. A test may share one with its rig. */
  changes = new Changes();
  private abort: AbortController | undefined;
  private welcome: Promise<void> | undefined;
  private reading: Promise<void> | undefined;
  private work: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly fetch: Fetch,
    readonly sessionId: string,
    private readonly token: string,
    readonly script: Script = (prompt) => [{ type: "item.upsert", item: { kind: "assistant_message", id: `a_${prompt.promptId}`, text: `done: ${prompt.content}` } }],
    readonly capabilities: string[] = ["interrupt", "permission_requests"],
  ) {}

  /** Take the spool of a bridge that stopped, as a bridge after a restart reads its spool file. */
  static restart(old: FakeBridge, fetch: Fetch, token: string): FakeBridge {
    const next = new FakeBridge(fetch, old.sessionId, token, old.script, old.capabilities);
    next.processNumber = old.processNumber;
    next.manual = old.manual;
    next.changes = old.changes;
    next.spool = old.spool.map((entry) => ({ ...entry }));
    next.bridgeSeq = old.bridgeSeq;
    next.acked = old.acked;
    for (const id of old.known) next.known.add(id);
    return next;
  }

  private path(action: string) {
    return `http://control.test/bridge/v1/sessions/${this.sessionId}/${action}`;
  }

  /** Open the command stream, wait for `welcome`, send `hello`, then send the spool again. */
  async connect(): Promise<void> {
    this.abort = new AbortController();
    const response = await this.fetch(
      new Request(this.path("commands"), { headers: { authorization: `Bearer ${this.token}` }, signal: this.abort.signal }),
    );
    if (response.status !== 200) throw new Error(`the command stream failed: ${response.status} ${await response.text()}`);
    let welcomed!: () => void;
    this.welcome = new Promise((resolve) => (welcomed = resolve));
    const signal = this.abort.signal;
    this.reading = readSse(response, (frame) => {
      if (frame.event === "heartbeat") return;
      const message = frame.data as BridgeDown;
      this.commands.push(message);
      this.notify("received", message);
      if (message.type === "superseded") {
        this.superseded = true;
        this.disconnect();
        this.changes.bump();
      } else if (message.type === "welcome") {
        this.acked = Math.max(this.acked, message.ackedBridgeSeq);
        this.spool = this.spool.filter((entry) => entry.bridgeSeq > this.acked);
        welcomed();
      } else if (message.type === "ack") {
        this.ackTo(message.bridgeSeq);
      } else if (message.type === "request.resolve") {
        // Not in the chain of commands: a prompt in progress waits for this answer.
        this.answer(message.requestId, message.resolution);
        void this.post([{ type: "command.result", commandId: message.commandId, ok: true }]);
      } else {
        this.work = this.work.then(() => this.handle(message)).then(() => this.notify("handled", message)).catch((error) => console.error("fake bridge:", error));
      }
    }, signal);
    await this.welcome;
    await this.post([{ type: "hello", harness: "fake", process: this.processNumber, capabilities: this.capabilities, resumeFromBridgeSeq: this.acked, ...this.helloExtra } as BridgeUp]);
    if (this.spool.length) await this.post(this.spool.map((entry) => ({ type: "event", ...entry })));
  }

  private readonly watchers: { when: "received" | "handled"; match: (message: BridgeDown) => boolean; wake: () => void }[] = [];

  /** Resolves when the next command that matches arrives. Call it before the action that sends the command. */
  received(match: (message: BridgeDown) => boolean): Promise<void> {
    return new Promise((wake) => this.watchers.push({ when: "received", match, wake }));
  }

  /** Resolves when the bridge has done the next command that matches (its result is posted). Call it before the action. */
  handled(match: (message: BridgeDown) => boolean): Promise<void> {
    return new Promise((wake) => this.watchers.push({ when: "handled", match, wake }));
  }

  private notify(when: "received" | "handled", message: BridgeDown): void {
    this.changes.bump();
    for (const watcher of this.watchers.filter((entry) => entry.when === when && entry.match(message))) {
      this.watchers.splice(this.watchers.indexOf(watcher), 1);
      watcher.wake();
    }
  }

  private readonly answers = new Map<string, { value?: unknown; wake?: (value: unknown) => void }>();

  /** Wait for the answer of a person to a request (a `request.resolve` command). */
  resolution(requestId: string): Promise<unknown> {
    const entry = this.answers.get(requestId);
    if (entry && "value" in entry) return Promise.resolve(entry.value);
    return new Promise((resolve) => this.answers.set(requestId, { wake: resolve }));
  }

  private answer(requestId: string, value: unknown) {
    const entry = this.answers.get(requestId);
    if (entry?.wake) entry.wake(value);
    else this.answers.set(requestId, { value });
  }

  disconnect(): void {
    this.abort?.abort();
  }

  /** Wait until the commands that arrived until now are done. A command still on its way is not waited for. */
  async idle(): Promise<void> {
    let last: Promise<unknown>;
    do {
      last = this.work;
      await last;
    } while (last !== this.work);
  }

  private ackTo(seq: number) {
    this.acked = Math.max(this.acked, seq);
    this.spool = this.spool.filter((entry) => entry.bridgeSeq > this.acked);
  }

  async post(messages: BridgeUp[]): Promise<void> {
    if (this.offline) {
      // The events stay in the spool.
      this.changes.bump();
      return;
    }
    const response = await this.fetch(
      new Request(this.path("events"), {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify({ messages }),
      }),
    );
    if (response.status !== 200) throw new Error(`the POST of events failed: ${response.status} ${await response.text()}`);
    this.ackTo(((await response.json()) as { ackedBridgeSeq: number }).ackedBridgeSeq);
    this.changes.bump();
  }

  /** Send durable events: each gets the next `bridgeSeq` and goes into the spool first. */
  async emit(events: AdapterEvent[], promptId?: string): Promise<void> {
    const entries = events.map((event) => ({ bridgeSeq: ++this.bridgeSeq, promptId, event }));
    this.spool.push(...entries);
    await this.post(entries.map((entry) => ({ type: "event", ...entry })));
  }

  async draft(itemId: string, text: string, promptId?: string): Promise<void> {
    await this.post([{ type: "draft", itemId, text, promptId, kind: "assistant" }]);
  }

  private async handle(message: BridgeDown): Promise<void> {
    switch (message.type) {
      case "prompt.start":
      case "prompt.resume": {
        // E8a: a continuation runs one time for each command ID, with the ID of a known prompt.
        const key = message.type === "prompt.resume" ? `resume:${message.commandId}` : message.promptId;
        if (this.known.has(key)) {
          await this.post([{ type: "command.result", commandId: message.commandId, ok: true }]);
          return;
        }
        this.known.add(key);
        this.activePrompt = message.promptId;
        if (this.manual) {
          await this.post([{ type: "command.result", commandId: message.commandId, ok: true }]);
          return;
        }
        const turnId = message.type === "prompt.resume" ? `turn_${message.commandId}` : `turn_${message.promptId}`;
        await this.emit([{ type: "turn.started", turnId, origin: "prompt", promptId: message.promptId }], message.promptId);
        const events = (await this.script({ promptId: message.promptId, content: message.content }, this)) ?? [];
        if (events.length) await this.emit(events, message.promptId);
        if (!events.some((event) => event.type.startsWith("turn."))) {
          await this.emit([{ type: "turn.completed", turnId, stopReason: "end" }], message.promptId);
        }
        await this.post([{ type: "command.result", commandId: message.commandId, ok: true }]);
        return;
      }
      case "park":
        // E8a: as sand-bridge: the checkpoint (not here), then the stop of the harness with `turn.parked`.
        if (this.parkGate) await this.parkGate;
        if (this.parkRefusal) {
          await this.post([{ type: "command.result", commandId: message.commandId, ok: false, error: this.parkRefusal }]);
          return;
        }
        await this.emit([...this.parkStopEvents, { type: "turn.parked", turnId: `turn_${this.activePrompt}`, requestIds: message.requestIds }], this.activePrompt);
        await this.post([{ type: "command.result", commandId: message.commandId, ok: true }]);
        return;
      case "configure":
        // As the OMP adapter, the result is the harness answer. The tests can refuse an approval-mode change.
        this.configured.push(message);
        if (message.model?.includes("rejected")) {
          await this.post([{ type: "command.result", commandId: message.commandId, ok: false, error: `Model not found: ${message.model}` }]);
          return;
        }
        if (message.approvalMode && this.approvalModeError) {
          await this.post([{ type: "command.result", commandId: message.commandId, ok: false, error: this.approvalModeError }]);
          return;
        }
        await this.post([{ type: "command.result", commandId: message.commandId, ok: true }]);
        return;
      case "shutdown":
        await this.post([{ type: "command.result", commandId: message.commandId, ok: true }]);
        if (this.stopOnShutdown) this.disconnect();
        return;
      default:
        await this.post([{ type: "command.result", commandId: (message as { commandId: string }).commandId, ok: true }]);
    }
  }
}
