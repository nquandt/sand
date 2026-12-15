/**
 * The OMP chat adapter: `omp --mode rpc-ui` on stdio (spike 0.1, docs/research/spike-omp-interface.md).
 *
 * The adapter writes one JSON line for each command to the standard input of omp, and gives each JSON line of the
 * standard output to `OmpRpcUiConverter`. The converter makes the adapter events. The adapter turns the text deltas
 * into drafts (the full text until now), because the log does not keep deltas.
 *
 * After `ready`, the adapter asks for the state, the models, and the thinking levels, and it asks for the events of
 * the subagents. After each prompt, it asks for the state and the session totals: they give the native session and the use.
 * If omp stops, the converter ends the open turn. The next prompt starts omp again with `--resume`.
 */
import type { Subprocess } from "bun";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OmpRpcUiConverter, OMP_CAPABILITIES } from "../adapters/omp/convert.ts";
import type { ApprovalMode, NativeHandle, RequestDecision } from "../contract/session.ts";
import { ompReplyForDecision } from "../adapters/omp/convert.ts";
import type { AdapterSink, ChatAdapter, TaggedEvent } from "./adapter.ts";

/**
 * E6 (docs/elicitation.md, section 3.4): the route `off`. omp has no switch of a tool at run time, thus the bridge
 * starts omp with this overlay (`--config`), which removes the `ask` tool, and appends `QUESTIONS_OFF_PROMPT` to the
 * system prompt. Recorded with omp 18.22.2: docs/research/recording-omp-questions-off.md.
 */
export const QUESTIONS_OFF_OVERLAY = "ask:\n  enabled: false\n";
export const QUESTIONS_OFF_FILE = "questions-off.yml";
export const QUESTIONS_OFF_PROMPT =
  "No person and no caller can answer questions in this session. Do not ask. Make a reasonable choice, say it in your final answer, and continue. If you cannot continue safely, stop and write a report of what you need.";
/** E6: the transcript notice when a UI request still comes with the route `off` (for example a `select` of an extension). */
export const QUESTIONS_OFF_NOTICE =
  "The agent asked a question, but the question route of this session is off: the bridge canceled the question, and the agent goes on without an answer.";

export interface OmpAdapterOptions {
  /** The omp program and the arguments before the bridge arguments. Default: ["omp"]. */
  command?: string[];
  /** More arguments for omp, for example ["--approval-mode", "always-ask"]. */
  args?: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  /** The number of the first omp process (see OmpRpcUiConverter). */
  process?: number;
  /** The time between two drafts of the same item. Default: 100 ms. */
  draftMs?: number;
  /** Lines of the standard error of omp. Default: the standard error of the bridge. */
  log?: (line: string) => void;
  /** The time that `configure` waits for the answer of omp. Default: 30 s. */
  answerMs?: number;
  /**
   * E6: the settings of the session (`Bridge.getHarnessSettings`), asked before each start of omp: a change to or from
   * the route `off` applies at the next start. Not there, null, or a failure: omp starts with its `ask` tool.
   */
  harnessSettings?: () => Promise<{ questions?: { route?: string } } | null>;
  /** E6: the folder of the overlay file of the route `off` (the state folder of the bridge). Default: the temp folder. */
  stateDir?: string;
}

type Json = Record<string, any>;

export class OmpChatAdapter implements ChatAdapter {
  readonly harness = "omp";
  readonly capabilities = OMP_CAPABILITIES;
  harnessVersion: string | undefined;
  private readonly converter: OmpRpcUiConverter;
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  /** Why the bridge stops omp (see ChatAdapter.stop): the message of a turn that the stop ends. */
  private stopReason: string | null = null;
  private stopping = false;
  private ready: Promise<void> = Promise.resolve();
  private nativeHandle: NativeHandle | undefined;
  private ids = 0;
  private approvalMode: ApprovalMode = "auto";
  private readonly openApprovals = new Set<string>();
  private started = false;
  /** A start that waits for the harness settings: a second `start` in that time waits for it (no second process). */
  private starting: Promise<void> | null = null;
  /** E6: the omp process runs with the route `off` (no `ask` tool): a UI request that still comes is canceled. */
  private questionsOff = false;
  /** The commands that wait for the `response` of omp, by the command ID. */
  private readonly waiting = new Map<string, { resolve: (data: Json) => void; reject: (error: Error) => void }>();
  /** The model that omp accepted last. A new omp process gets it again before a prompt. */
  private model: { provider: string; modelId: string } | undefined;
  private drafts = new Map<string, { draft: { promptId: string | null; itemId: string; kind: "assistant" | "reasoning"; text: string }; timer: ReturnType<typeof setTimeout> | null; sent: string }>();

  constructor(
    private readonly sink: AdapterSink,
    private readonly options: OmpAdapterOptions,
  ) {
    this.converter = new OmpRpcUiConverter({ process: options.process });
  }

  get processNumber(): number {
    return this.converter.processNumber;
  }

  native(): NativeHandle | undefined {
    return this.nativeHandle;
  }

  /** The session file of OMP and its sibling folder (artifacts, blobs, `changes.jsonl`). */
  nativeFiles(): string[] {
    const file = (this.nativeHandle?.data as { sessionFile?: unknown } | undefined)?.sessionFile;
    if (typeof file !== "string" || !file.endsWith(".jsonl")) return [];
    return [file, file.slice(0, -".jsonl".length)];
  }

  running(): boolean {
    return this.proc !== null;
  }

  start(options: { resume?: NativeHandle } = {}): Promise<void> {
    if (this.proc) return Promise.resolve();
    this.starting ??= this.startProcess(options).finally(() => (this.starting = null));
    return this.starting;
  }

  private async startProcess(options: { resume?: NativeHandle }): Promise<void> {
    const off = await this.routeOff();
    if (this.started) this.converter.newProcess();
    this.started = true;
    if (options.resume) this.nativeHandle = options.resume;
    const resumeFile = (this.nativeHandle?.data as { sessionFile?: string } | undefined)?.sessionFile;
    let offArgs: string[] = [];
    if (off) {
      const overlay = join(this.options.stateDir ?? tmpdir(), QUESTIONS_OFF_FILE);
      writeFileSync(overlay, QUESTIONS_OFF_OVERLAY, { mode: 0o600 });
      offArgs = ["--config", overlay, "--append-system-prompt", QUESTIONS_OFF_PROMPT];
    }
    const argv = [
      ...(this.options.command ?? ["omp"]),
      "--mode", "rpc-ui", "--no-title",
      ...(resumeFile ? ["--resume", resumeFile] : []),
      ...(this.options.args ?? []),
      ...offArgs,
      "--approval-mode", "always-ask",
    ];
    const proc = Bun.spawn(argv, { cwd: this.options.cwd, env: this.options.env ?? process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.stopping = false;
    this.proc = proc;
    this.questionsOff = off;
    let markReady!: () => void;
    this.ready = new Promise((resolve) => (markReady = resolve));
    void this.readLines(proc.stdout, (line) => this.fromOmp(line, markReady));
    void this.readLines(proc.stderr, (line) => (this.options.log ?? ((text) => process.stderr.write(`omp: ${text}\n`)))(line));
    void proc.exited.then((code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      markReady();
      const rawSignal = proc.signalCode;
      const signal = typeof rawSignal === "number" ? (rawSignal === 9 ? "SIGKILL" : `signal ${rawSignal}`) : rawSignal;
      const exit = signal ? `${signal} (exit code ${code})` : `exit code ${code}`;
      (this.options.log ?? ((line) => process.stderr.write(`omp: ${line}\n`)))(`omp exited with ${exit}`);
      for (const [id, waiter] of this.waiting) {
        this.waiting.delete(id);
        waiter.reject(new Error(`omp stopped (exit code ${code}) before it answered`));
      }
      this.flushDrafts();
      this.out(this.converter.processExitedTagged(code, this.stopReason ?? undefined, signal, this.stopping));
      this.stopReason = null;
      this.stopping = false;
    });
    // A process that never says `ready` must not stop the bridge for ever.
    await Promise.race([this.ready, Bun.sleep(60_000)]);
    if (this.proc !== proc) throw new Error("omp stopped before it was ready");
  }

  /** E6: true when the settings of the session have the question route `off`. A failure is logged and is not `off`. */
  private async routeOff(): Promise<boolean> {
    if (!this.options.harnessSettings) return false;
    try {
      return (await this.options.harnessSettings())?.questions?.route === "off";
    } catch (error) {
      (this.options.log ?? ((text) => process.stderr.write(`${text}\n`)))(`the harness settings were not read (${error instanceof Error ? error.message : String(error)}); omp starts with its ask tool`);
      return false;
    }
  }

  async prompt(command: { commandId: string; promptId: string; text: string; delivery: "queue" | "steer" }): Promise<void> {
    await this.ensure();
    const steer = command.delivery === "steer";
    this.out(this.converter.noteCommandTagged({ type: steer ? "steer" : "prompt", commandId: command.commandId, promptId: command.promptId, text: command.text }));
    this.write({ id: command.commandId, type: steer ? "steer" : "prompt", message: command.text });
  }

  async interrupt(commandId: string): Promise<void> {
    if (!this.proc) return;
    this.out(this.converter.noteCommandTagged({ type: "interrupt", commandId }));
    this.write({ id: commandId, type: "abort" });
  }

  async answer(requestId: string, decision: RequestDecision): Promise<void> {
    if (!this.converter.uiRequest(requestId) || !this.proc) throw new Error(`the request ${requestId} is not open`);
    this.answerUiRequest(requestId, decision, true);
  }

  /**
   * Change the model or the thinking level. It returns when omp accepted the change, and it throws the error of
   * omp when omp refused it. Thus the result of the `configure` command is the answer of omp.
   */
  async configure(change: { model?: string; mode?: string; thinking?: string; approvalMode?: ApprovalMode }): Promise<void> {
    if (change.mode !== undefined) throw new Error("the OMP adapter has no modes");
    await this.ensure();
    if (change.approvalMode !== undefined) {
      this.approvalMode = change.approvalMode;
      if (change.approvalMode === "auto") {
        for (const id of [...this.openApprovals]) this.answerUiRequest(id, { type: "allow_once" }, true);
      }
    }
    if (change.model) {
      const slash = change.model.indexOf("/");
      if (slash <= 0) throw new Error(`the model must be "<provider>/<model>", not "${change.model}"`);
      const model = { provider: change.model.slice(0, slash), modelId: change.model.slice(slash + 1) };
      await this.ask({ type: "set_model", ...model });
      this.model = model;
    }
    if (change.thinking) await this.ask({ type: "set_thinking_level", level: change.thinking });
  }

  async stop(reason?: string): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.stopReason = reason ?? null;
    this.stopping = true;
    proc.stdin.end();
    await this.reap(proc);
  }

  /** Wait for the exit of omp; after 5 seconds, kill it. */
  private async reap(proc: Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
    const stopped = await Promise.race([proc.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
    if (!stopped) proc.kill("SIGKILL");
    await proc.exited;
  }

  /** E8a: see `ChatAdapter.park`. The converter makes `turn.parked` when omp exits (`processExitedTagged`). */
  async park(requestIds: string[], save: () => Promise<void>): Promise<void> {
    const proc = this.proc;
    if (!proc) throw new Error("omp does not run");
    this.converter.park(requestIds);
    try {
      await save();
      // omp may have closed a request while the checkpoint ran (`cancel`): check again before the stop.
      this.converter.park(requestIds);
    } catch (error) {
      // The exit of omp is not a park now: the turn goes on.
      this.converter.cancelPark();
      throw error;
    }
    for (const id of requestIds) this.openApprovals.delete(id);
    // SIGTERM, not the end of the standard input: at that end, omp 18.22.2 fails the waiting `ask` call and writes the
    // failure and an aborted model turn to its session file, after the checkpoint. On SIGTERM it writes nothing more,
    // and `--resume` then shows the call as "outcome unknown" (docs/elicitation.md, section 4.1). The converter drops
    // whatever omp still sends (`stopForPark`).
    this.converter.stopForPark();
    proc.kill("SIGTERM");
    await this.reap(proc);
  }

  // ------------------------------------------------------------ inside

  private async ensure(): Promise<void> {
    if (!this.proc) await this.start();
    await this.ready;
  }

  private nextId(): string {
    return `b${++this.ids}`;
  }

  /** Write a command and wait for its `response`. A refusal of omp (`success: false`) throws its error. */
  private ask(command: Json): Promise<Json> {
    const id = this.nextId();
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`omp did not answer the command ${command.type}`));
      }, this.options.answerMs ?? 30_000);
      this.waiting.set(id, {
        resolve: (data) => (clearTimeout(timer), resolve(data)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      try {
        this.write({ id, ...command });
      } catch (error) {
        this.waiting.delete(id);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  private write(message: Json): void {
    const proc = this.proc;
    if (!proc) throw new Error("omp does not run");
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    void proc.stdin.flush();
  }

  private async readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (line) onLine(line);
      }
    }
    if (buffer) onLine(buffer);
  }

  private fromOmp(line: string, markReady: () => void): void {
    let message: Json;
    try {
      message = JSON.parse(line);
    } catch {
      (this.options.log ?? ((text) => process.stderr.write(`omp (not JSON): ${text}\n`)))(line);
      return;
    }
    if (message.type === "response" && typeof message.id === "string" && this.waiting.has(message.id)) {
      const waiter = this.waiting.get(message.id)!;
      this.waiting.delete(message.id);
      if (message.success === false) {
        // The bridge sends the error in the command result; the converter makes no second notice.
        waiter.reject(new Error(typeof message.error === "string" ? message.error : `omp refused the command ${message.command ?? ""}`.trim()));
        return;
      }
      waiter.resolve(message);
    }
    if (message.type === "ready") {
      if (typeof message.version === "string") this.harnessVersion = message.version;
      // A new omp process (after a stop) starts with its default model: set the model of the person again first.
      if (this.model) this.write({ id: this.nextId(), type: "set_model", ...this.model });
      for (const type of ["get_state", "get_available_models", "get_available_thinking_levels"]) this.write({ id: this.nextId(), type });
      this.write({ id: this.nextId(), type: "set_subagent_subscription", level: "events" });
      markReady();
    }
    const tagged = this.converter.pushTagged(message);
    let visible = tagged;
    if (message.type === "extension_ui_request") {
      const opened = tagged.find((entry) => entry.event.type === "request.opened");
      if (opened?.event.type === "request.opened" && opened.event.request.kind === "permission") {
        if (this.approvalMode === "auto") {
          visible = tagged.filter((entry) => entry.event.type !== "request.opened");
          this.answerUiRequest(opened.event.request.id, { type: "allow_once" }, false);
        } else {
          this.openApprovals.add(opened.event.request.id);
        }
      } else if (opened?.event.type === "request.opened" && this.questionsOff) {
        // E6, the route `off`: nobody may get the question. Cancel it at once and say so in the transcript.
        const omp = this.converter.uiRequest(opened.event.request.id);
        if (omp) {
          this.write({ type: "extension_ui_response", id: omp.id, cancelled: true });
          this.converter.noteCommandTagged({ type: "answer", requestId: opened.event.request.id, decision: { type: "deny" } });
          visible = [
            ...tagged.filter((entry) => entry.event.type !== "request.opened"),
            { promptId: opened.promptId, event: { type: "notice", level: "warning", message: QUESTIONS_OFF_NOTICE } },
          ];
        }
      }
    }
    this.out(visible);
    for (const reply of this.converter.takeAutoReplies()) this.write(reply);
    // A new model can have another context window: get the state again for the context meter.
    if (message.type === "response" && message.command === "set_model" && message.success !== false) {
      this.write({ id: this.nextId(), type: "get_state" });
    }
    if (message.type === "prompt_result") {
      this.write({ id: this.nextId(), type: "get_state" });
      this.write({ id: this.nextId(), type: "get_session_stats" });
    }
  }
  /** Answer a tool approval without converting ordinary agent questions into automatic decisions. */
  private answerUiRequest(requestId: string, decision: RequestDecision, report: boolean): void {
    const request = this.converter.uiRequest(requestId);
    if (!request || !this.proc) return;
    this.write(this.converter.replyForDecision(requestId, decision) ?? ompReplyForDecision(request, decision));
    const events = this.converter.noteCommandTagged({ type: "answer", requestId, decision });
    this.openApprovals.delete(requestId);
    if (report) this.out(events);
  }

  /** Send the durable events, and make drafts from the deltas. */
  private out(tagged: TaggedEvent[]): void {
    const durable: TaggedEvent[] = [];
    for (const entry of tagged) {
      const event = entry.event;
      if (event.type === "item.text.delta") {
        this.addDelta(entry.promptId, event.itemId, event.kind, event.text);
        continue;
      }
      if (event.type === "item.upsert") this.dropDraft(event.item.id);
      if (event.type === "native.changed") this.nativeHandle = event.native;
      durable.push(entry);
    }
    if (durable.length) this.sink.events(durable);
  }

  private addDelta(promptId: string | null, itemId: string, kind: "assistant" | "reasoning", text: string): void {
    let entry = this.drafts.get(itemId);
    if (!entry) {
      entry = { draft: { promptId, itemId, kind, text: "" }, timer: null, sent: "" };
      this.drafts.set(itemId, entry);
    }
    entry.draft.text += text;
    if (entry.timer) return;
    const own = entry;
    own.timer = setTimeout(() => {
      own.timer = null;
      if (this.drafts.get(itemId) !== own || own.sent === own.draft.text) return;
      own.sent = own.draft.text;
      this.sink.draft({ ...own.draft });
    }, this.options.draftMs ?? 100);
  }

  private dropDraft(itemId: string): void {
    const entry = this.drafts.get(itemId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.drafts.delete(itemId);
  }

  private flushDrafts(): void {
    for (const entry of this.drafts.values()) if (entry.timer) clearTimeout(entry.timer);
    this.drafts.clear();
  }
}
