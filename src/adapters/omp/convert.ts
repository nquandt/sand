/**
 * The converter from `omp --mode rpc-ui` messages to sand adapter events (docs/ui-architecture.md, sections 7 and 8).
 *
 * This file has no I/O. The bridge gives each message from omp to `push`, and tells the converter about its own
 * commands with `noteCommand` and `processExited`. The converter keeps the state that the rules of section 7 need:
 *
 * - Exactly one end event for each turn. Before the end event, the converter closes the open tool calls and the open requests.
 * - An approval has no tool call ID. The converter connects it to the last tool call that started and has the same tool name.
 *
 * The item IDs are stable. The converter uses the omp IDs where they exist (tool call IDs, request IDs, subagent IDs).
 * omp starts the message IDs again in each process (`msg-1`, ...). Thus a message item ID has the process number:
 * `proc1/msg-2/1` is block 1 of message `msg-2` of process 1. A subagent message has no omp ID. Its item ID is
 * `<subagent id>/m<n>/<block>`.
 *
 * The OMP version of the recording is 18.22.2 (spike 0.1, docs/research/spike-omp-interface.md).
 * The mark [not verified] shows a mapping that no recording has.
 */
import type { AdapterEvent, AgentRequest, Capability, Item, RequestDecision, SessionConfigState, ToolDetail } from "../../contract/session.ts";

type Json = Record<string, any>;
type ToolCallItem = Extract<Item, { kind: "tool_call" }>;
type SubagentItem = Extract<Item, { kind: "subagent" }>;
type BackgroundJobItem = Extract<Item, { kind: "background_job" }>;
type RunStatus = ToolCallItem["status"];

/**
 * The capabilities of the OMP adapter with `rpc-ui`. Spike 0.1 saw each one in a recording.
 * Not in the list, because no recording has them: `prompt.image`, `prompt.queue` (the follow-up queue),
 * `prompt.command`, `session.replay`, `plan.approval`, `compaction` (the converter maps
 * `auto_compaction_start` and `auto_compaction_end` [not verified]).
 */
export const OMP_CAPABILITIES: Capability[] = [
  "prompt.steer",
  "session.resume",
  "session.configure",
  "permission",
  "question",
  "todo",
  "subagent",
  "subagent.events",
  "usage.tokens",
  "usage.context",
  "config.thinking",
  "background_jobs",
];

/** The maximum length of a tool output in an item. A longer output gets a cut and a mark. */
export const MAX_TOOL_OUTPUT = 32 * 1024;

/** A command that the bridge sent to omp. The converter must know it to tag the events. */
export type OmpCommandNote =
  | { type: "prompt"; commandId: string; promptId: string; text: string }
  | { type: "steer"; commandId: string; promptId: string; text: string }
  | { type: "interrupt"; commandId?: string }
  | { type: "answer"; requestId: string; decision: RequestDecision };

/** An `extension_ui_request` of omp, as the converter keeps it. */
export interface OmpUiRequest {
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: (string | { label: string; description?: string })[];
  questions?: { id: string; question?: string; header?: string; options?: { label: string }[]; multiSelect?: boolean }[];
  selectionMarker?: string;
  /** A checkbox `select`: the rows that are checked now. */
  checkedIndices?: number[];
  /** A checkbox `select`: the number of rows that can be checked. The rows after them are actions ("Done selecting"). */
  markableCount?: number;
  /** An `editor`: the text at the start. */
  prefill?: string;
}

/**
 * The rest of an answer of the person that omp asks for in more than one request. The `ask` tool of omp asks a form
 * field by field on RPC: a checkbox group is a loop of `select` requests (each reply toggles one row, the "Done
 * selecting" row ends it), and the "Other" row is followed by an `input` request for the text. The person answers the
 * whole field once; the converter answers the next requests of that field.
 */
interface AnswerPlan {
  /** The options of the checkbox field, to know that the next `select` is the same field. Empty for a radio field. */
  field: string;
  /** The options that must be checked at the end. */
  target: string[];
  /** The free text for the "Other" row. */
  other?: string;
  /** The text for the next `input` request, after the "Other" row. */
  typing?: string;
  otherSent?: boolean;
  /** The number of automatic replies, a guard against a loop. */
  steps: number;
}

/** An event with the prompt ID of the turn that was active when the event came. The bridge sends it in the `event` frame. */
export interface TaggedEvent {
  promptId: string | null;
  event: AdapterEvent;
}

/** The text of the select option that lets the user type a free answer. */
const OTHER_OPTION = /^other \(type your own\)$/i;

function optionLabel(option: string | { label: string }): string {
  return typeof option === "string" ? option : option.label;
}

/** The number of rows of a `select` that the person can check. */
function markableOf(request: OmpUiRequest, labels: string[]): number {
  return Math.max(0, Math.min(request.markableCount ?? labels.length, labels.length));
}

/**
 * Make the omp reply (`extension_ui_response`) for a decision of the user.
 * The bridge writes the result as one JSON line to the standard input of omp.
 *
 * Verified with the recording: `select` with "Approve" (allow_once), and `select` with an answer value.
 * [not verified] "Approve <tool> for this session", "Deny", `confirm`, `input`, `editor`, `ask`, and the cancel reply.
 * omp has no field for the message of a deny. The converter drops it.
 */
export function ompReplyForDecision(request: OmpUiRequest, decision: RequestDecision): Json {
  const base = { type: "extension_ui_response", id: request.id };
  const options = (request.options ?? []).map(optionLabel);
  switch (request.method) {
    case "select": {
      if (decision.type === "allow_once") return { ...base, value: options.find((o) => o === "Approve") ?? options.find((o) => /^approve/i.test(o)) ?? "Approve" };
      if (decision.type === "allow_session") return { ...base, value: options.find((o) => /for this session/i.test(o)) ?? "Approve" };
      if (decision.type === "deny") {
        const deny = options.find((o) => /^deny/i.test(o));
        return deny ? { ...base, value: deny } : { ...base, cancelled: true };
      }
      const value = decision.values[0]?.[0];
      if (value === undefined) return { ...base, cancelled: true };
      // A free answer goes as the value. [not verified] omp can ask for the text in a second request after "Other".
      const known = options.find((o) => o.toLowerCase() === value.toLowerCase());
      return { ...base, value: known ?? value };
    }
    case "confirm":
      return { ...base, confirmed: decision.type === "allow_once" || decision.type === "allow_session" };
    case "input":
    case "editor": {
      if (decision.type !== "answer") return { ...base, cancelled: true };
      return { ...base, value: decision.values[0]?.[0] ?? "" };
    }
    case "ask": {
      if (decision.type !== "answer") return { ...base, cancelled: true };
      return {
        ...base,
        answers: (request.questions ?? []).map((q, index) => ({ id: q.id, selectedOptions: decision.values[index] ?? [] })),
      };
    }
    default:
      return { ...base, cancelled: true };
  }
}

/** The outcome of a request after a decision. */
function outcomeOf(decision: RequestDecision): "allowed" | "denied" | "answered" {
  if (decision.type === "deny") return "denied";
  if (decision.type === "answer") return "answered";
  return "allowed";
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c && c.type === "text" && typeof c.text === "string").map((c) => c.text as string).join("");
}

function cut(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT)}\n[sand: the output was cut at ${MAX_TOOL_OUTPUT} characters]`;
}

/** Find the path in a hashline patch of the `edit` tool: `[notes.txt#9DA9]`. */
function editPath(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  return /^\[([^\]#]+)#[0-9A-Fa-f]+\]/m.exec(input)?.[1];
}

function parseObject(text: unknown): Json | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
  } catch { return undefined; }
}

/**
 * The tool that a call really runs. omp mounts some tools as devices: `write xd://<tool>` with the arguments as JSON
 * content calls `<tool>`. An MCP gateway gives the meta-tool `call_tool({ name, arguments })`, which calls `name`.
 * The transcript shows the real tool, not `write` or `call_tool`. The intent (`i`) of a device payload is the intent.
 */
export function resolveTool(name: string, args: Json, intent?: string): { name: string; args: Json; intent?: string } {
  let tool = name, input = args, why = intent;
  const device = tool === "write" && typeof input.path === "string" ? /^xd:\/\/([^/?#\s]+)\/?$/.exec(input.path)?.[1] : undefined;
  if (device) {
    const payload = parseObject(input.content);
    tool = device;
    input = payload ? { ...payload } : {};
    if (typeof input.i === "string") { why ??= input.i; delete input.i; }
  }
  if (/(^|_)call_tool$/.test(tool) && typeof input.name === "string" && input.name && !/(^|_)call_tool$/.test(input.name)) {
    const inner = input.arguments;
    tool = input.name;
    input = inner && typeof inner === "object" && !Array.isArray(inner) ? inner as Json : {};
  }
  return { name: tool, args: input, ...(why ? { intent: why } : {}) };
}

/** Make the `ToolDetail` of a tool call from its name, its arguments, and (when it ended) its result. */
export function toolDetail(name: string, args: Json, intent: string | undefined, result?: Json): ToolDetail {
  const details: Json = result?.details ?? {};
  const output = result ? cut(textOf(result.content)) : undefined;
  switch (name) {
    case "bash": {
      const detail: ToolDetail = { type: "shell", command: String(args.command ?? "") };
      if (typeof args.cwd === "string") detail.cwd = args.cwd;
      if (output !== undefined) detail.output = output;
      // The shell trace of omp has the exit status of the command. A command that went to the background has no exit status yet.
      if (result && !details.async && typeof details.trace?.status === "number") detail.exitCode = details.trace.status;
      return detail;
    }
    case "read": {
      const path = String(args.path ?? "");
      if (/^https?:\/\//i.test(path)) return { type: "fetch", url: path };
      return { type: "read", path };
    }
    case "edit": {
      const path = (typeof details.path === "string" ? details.path : undefined) ?? editPath(args.input) ?? "";
      const detail: ToolDetail = { type: "edit", path };
      // The diff is in the omp line format ("-1|old", "+1|new", " 2|same"), not a unified diff.
      if (typeof details.diff === "string") detail.diff = details.diff;
      return detail;
    }
    case "write":
      return { type: "write", path: String(args.path ?? "") };
    case "grep":
      return { type: "search", query: String(args.pattern ?? "") };
    case "glob":
      return { type: "search", query: String(args.path ?? "") };
    case "web_search":
      return { type: "search", query: String(args.query ?? "") };
    default: {
      // The search of an MCP gateway (`tool_search`, `mcp__<server>__tool_search`) finds the other tools.
      if (/(^|_)tool_search$/.test(name) && typeof args.query === "string") return { type: "search", query: args.query };
      const detail: ToolDetail = { type: "other", input: args };
      if (intent) detail.title = intent;
      if (output !== undefined) detail.output = output;
      return detail;
    }
  }
}

interface ToolState {
  item: ToolCallItem;
  /** The name that omp gave (`write` for a device call); `item.name` is the resolved tool. */
  raw: string;
  args: Json;
  intent?: string;
  open: boolean;
  order: number;
}

interface TextState {
  kind: "assistant" | "reasoning";
  text: string;
  closed: boolean;
}

interface TurnState {
  turnId: string;
  promptId: string | null;
  origin: "prompt" | "agent";
  commandId?: string;
  interrupted: boolean;
  stopReason: "end" | "max_tokens" | "refusal" | "other";
}

interface PendingPrompt {
  commandId: string;
  promptId: string;
}

interface OpenRequest {
  request: AgentRequest;
  omp: OmpUiRequest;
}

/** The converter. One object for each session; it lives over process restarts. */
/** Readable text for an error of omp: a string, an object with `message`, or other JSON. */
export function errorText(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "string") return value;
  if (typeof value === "object" && typeof (value as { message?: unknown }).message === "string") return (value as { message: string }).message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export class OmpRpcUiConverter {
  private proc: number;

  /**
   * `process`: the number of the first omp process. A bridge that starts again gives a number that it did not use
   * before, thus the item IDs of the new process do not collide with the IDs in the log.
   */
  constructor(options: { process?: number } = {}) {
    this.proc = options.process ?? 1;
  }

  /** The number of the omp process now. */
  get processNumber(): number {
    return this.proc;
  }
  private out: TaggedEvent[] = [];
  private turn: TurnState | null = null;
  private pendingPrompts: PendingPrompt[] = [];
  private pendingSteers: PendingPrompt[] = [];
  private agentTurns = 0;
  private compactions = 0;
  private openCompaction: string | null = null;
  private order = 0;
  private tools = new Map<string, ToolState>();
  private texts = new Map<string, TextState>();
  private requests = new Map<string, OpenRequest>();
  private subagents = new Map<string, SubagentItem>();
  private subagentMessages = new Map<string, number>();
  private jobs = new Map<string, BackgroundJobItem>();
  private config: SessionConfigState = { models: [] };
  private configJson = "";
  private nativeJson = "";
  private plan: AnswerPlan | null = null;
  private autoReplies: Json[] = [];
  /** E8a: the next exit of the process is a park: the requests that stay open (see `park`). */
  private parking: string[] | null = null;
  /** E8a: omp stops for the park (`stopForPark`): its messages until the exit are the stop, not the turn. */
  private parkStopping = false;

  /** The prompt ID of the active turn, or null. */
  get activePromptId(): string | null {
    return this.turn?.promptId ?? null;
  }

  /** The open requests. The bridge uses them to make the reply with `ompReplyForDecision`. */
  uiRequest(requestId: string): OmpUiRequest | undefined {
    return this.requests.get(requestId)?.omp;
  }

  /**
   * The omp reply for a decision of the person. For a field of the `ask` tool that omp asks in more than one request,
   * the converter keeps the rest of the answer, and answers the next requests itself (`takeAutoReplies`).
   */
  replyForDecision(requestId: string, decision: RequestDecision): Json | undefined {
    const omp = this.uiRequest(requestId);
    if (!omp) return undefined;
    const base = { type: "extension_ui_response", id: omp.id };
    const labels = (omp.options ?? []).map(optionLabel);
    this.plan = null;
    if (decision.type === "answer" && omp.method === "select") {
      const picked = (decision.values[0] ?? []).map((v) => v.trim()).filter(Boolean);
      if (omp.selectionMarker === "checkbox") {
        const choices = labels.slice(0, markableOf(omp, labels));
        const options = choices.filter((o) => !OTHER_OPTION.test(o));
        const extra = picked.filter((v) => !options.includes(v));
        const plan: AnswerPlan = { field: JSON.stringify(choices), target: picked.filter((v) => options.includes(v)), steps: 0, ...(extra.length ? { other: extra.join(", ") } : {}) };
        this.plan = plan;
        const step = this.checkboxStep(omp, labels, plan);
        if (step !== undefined) return { ...base, value: step };
        this.plan = null;
      } else {
        const otherRow = labels.find((o) => OTHER_OPTION.test(o));
        const value = picked[0];
        const known = value === undefined ? undefined : labels.find((o) => o.toLowerCase() === value.toLowerCase());
        if (value !== undefined && known === undefined && otherRow !== undefined) {
          // A free answer: omp takes the "Other" row, then asks for the text.
          this.plan = { field: "", target: [], typing: value, steps: 0 };
          return { ...base, value: otherRow };
        }
      }
    }
    return ompReplyForDecision(omp, decision);
  }

  /** The replies that the converter made for requests that the person answered before (see `replyForDecision`). */
  takeAutoReplies(): Json[] {
    const replies = this.autoReplies;
    this.autoReplies = [];
    return replies;
  }

  /** The next reply of a checkbox field: a row to toggle, the "Other" row, or "Done selecting". Undefined: no reply is possible. */
  private checkboxStep(omp: OmpUiRequest, labels: string[], plan: AnswerPlan): string | undefined {
    const markable = markableOf(omp, labels);
    const checked = new Set(omp.checkedIndices ?? []);
    let otherIndex = -1;
    for (let i = 0; i < markable; i++) {
      const label = labels[i]!;
      if (OTHER_OPTION.test(label)) {
        otherIndex = i;
        continue;
      }
      if (plan.target.includes(label) !== checked.has(i)) return label;
    }
    if (otherIndex >= 0) {
      if (plan.other !== undefined && !plan.otherSent && !checked.has(otherIndex)) {
        plan.otherSent = true;
        plan.typing = plan.other;
        return labels[otherIndex];
      }
      if (plan.other === undefined && checked.has(otherIndex)) return labels[otherIndex];
    }
    if (labels.length > markable) {
      this.plan = null;
      return labels[markable];
    }
    return undefined;
  }

  /** The automatic reply for a request of a field that the person answered already, or undefined. */
  private planStep(omp: OmpUiRequest, labels: string[]): string | undefined {
    const plan = this.plan;
    if (!plan) return undefined;
    plan.steps++;
    if (plan.steps <= 64) {
      if (omp.method === "input" && plan.typing !== undefined) {
        const text = plan.typing;
        plan.typing = undefined;
        if (plan.field === "") this.plan = null;
        return text;
      }
      if (omp.method === "select" && omp.selectionMarker === "checkbox" && plan.field !== "" && plan.field === JSON.stringify(labels.slice(0, markableOf(omp, labels)))) {
        const step = this.checkboxStep(omp, labels, plan);
        if (step !== undefined) return step;
      }
    }
    this.plan = null;
    return undefined;
  }

  push(msg: unknown): AdapterEvent[] {
    return this.pushTagged(msg).map((t) => t.event);
  }

  pushTagged(msg: unknown): TaggedEvent[] {
    if (msg && typeof msg === "object" && !this.parkStopping) this.handle(msg as Json);
    return this.flush();
  }

  noteCommand(cmd: OmpCommandNote): AdapterEvent[] {
    return this.noteCommandTagged(cmd).map((t) => t.event);
  }

  noteCommandTagged(cmd: OmpCommandNote): TaggedEvent[] {
    switch (cmd.type) {
      case "prompt":
        this.pendingPrompts.push({ commandId: cmd.commandId, promptId: cmd.promptId });
        break;
      case "steer":
        this.pendingSteers.push({ commandId: cmd.commandId, promptId: cmd.promptId });
        break;
      case "interrupt":
        if (this.turn) this.turn.interrupted = true;
        break;
      case "answer": {
        const open = this.requests.get(cmd.requestId);
        if (open) {
          this.requests.delete(cmd.requestId);
          this.emit({ type: "request.closed", requestId: cmd.requestId, outcome: outcomeOf(cmd.decision) });
        }
        break;
      }
    }
    return this.flush();
  }

  /**
   * E8a (docs/elicitation.md, section 3.5): the next exit of the omp process is a park, not a failure. The converter
   * then sends `turn.parked` in place of the end event, keeps the requests and the tool calls open (in the log), and
   * sends no `runtime.exited`. Throws when no turn runs or a request is not open: the caller does not stop omp then.
   */
  park(requestIds: string[]): void {
    if (!this.turn) throw new Error("no turn runs");
    const missing = requestIds.filter((id) => !this.requests.has(id));
    if (!requestIds.length || missing.length) throw new Error(`the requests ${missing.join(", ") || "(none)"} are not open`);
    // The one exception to "no running tool": the tool calls of these requests. Any other running call refuses the park.
    const linked = new Set(requestIds.map((id) => this.requests.get(id)?.request.toolCallItemId));
    const busy = [...this.tools.entries()].filter(([id, tool]) => tool.open && !linked.has(id)).map(([id]) => id);
    if (busy.length) throw new Error(`the tool calls ${busy.join(", ")} still run`);
    this.parking = [...requestIds];
  }

  /** E8a: the park did not happen (its checkpoint failed): the next exit of omp is a failure again. */
  cancelPark(): void {
    this.parking = null;
    this.parkStopping = false;
  }

  /**
   * E8a: the stop of omp for the park starts (after `park`). The converter drops each message of this omp process
   * from now on (also lines read after its exit), until `newProcess`. omp 18.22.2 ends an open dialog when its client
   * disconnects: the `ask` call fails ("RPC client disconnected before extension UI response completed"), `cancel`
   * closes its request, and the model turn ends as aborted. That is the stop, not the answer: the requests stay open
   * and the tool calls `running` until the continuation.
   */
  stopForPark(): void {
    if (!this.parking) throw new Error("no park was prepared");
    this.parkStopping = true;
  }

  /**
   * The omp process stopped. Close the open turn with exactly one end event, fail the prompts that did not start,
   * and stop the subagents and background jobs of the process. Then send `runtime.exited`. After `park`: `turn.parked`.
   */
  processExited(code: number | null, message?: string, signal?: string | null, intentional = false): AdapterEvent[] {
    return this.processExitedTagged(code, message, signal, intentional).map((t) => t.event);
  }

  processExitedTagged(code: number | null, message?: string, signal?: string | null, intentional = false): TaggedEvent[] {
    const parking = this.parking;
    this.parking = null;
    if (parking && this.turn) {
      for (const [id, text] of this.texts) {
        if (!text.closed) this.closeText(id, text.text);
      }
      // The tool calls of the requests stay `running` in the log: the answer resumes the work. The new process forgets them.
      for (const tool of this.tools.values()) tool.open = false;
      this.requests.clear();
      this.emit({ type: "turn.parked", turnId: this.turn.turnId, requestIds: parking });
      this.turn = null;
      this.pendingSteers = [];
      return this.flush();
    }
    // SIGKILL may be an OOM kill, but the signal alone does not prove the cause.
    const unfinishedPrompt = this.turn !== null || this.pendingPrompts.length > 0;
    const killedBySigkill = !message && !intentional && signal === "SIGKILL";
    const exitedDuringPrompt = !message && !intentional && code === 0 && unfinishedPrompt;
    const failureCode = killedBySigkill ? "sandbox_resources" : exitedDuringPrompt ? "harness_exited" : "process_exited";
    const reason = message ?? (killedBySigkill
      ? `omp was killed by SIGKILL (exit code ${code}); the sandbox may have run out of resources. Check the sandbox logs and memory limit, then select Retry.`
      : exitedDuringPrompt
        ? "omp exited normally while the prompt was still running; a command may have been aborted. The cause is unknown. Check the sandbox logs and resources, then select Retry."
        : signal
          ? `omp stopped after ${signal} (exit code ${code})`
          : `omp stopped with the exit code ${code}`);
    if (this.turn) {
      if (this.turn.interrupted) this.endTurn({ type: "turn.canceled", turnId: this.turn.turnId }, "canceled");
      else this.endTurn({ type: "turn.failed", turnId: this.turn.turnId, message: reason, code: failureCode }, "failed");
    }
    for (const p of this.pendingPrompts.splice(0)) {
      this.startTurn(p, "prompt");
      this.endTurn({ type: "turn.failed", turnId: this.turn!.turnId, message: reason, code: failureCode }, "failed");
    }
    this.pendingSteers = [];
    for (const sub of this.subagents.values()) {
      if (sub.status === "running") this.upsert({ ...sub, status: "canceled" });
    }
    for (const job of this.jobs.values()) {
      if (job.status === "running") this.upsert({ ...job, status: "canceled" });
    }
    const runtimeMessage = message ?? (signal || exitedDuringPrompt ? reason : undefined);
    this.emit({ type: "runtime.exited", code, ...(runtimeMessage ? { message: runtimeMessage } : {}) });
    return this.flush();
  }

  /** A new omp process starts (for example `--resume` after a restart). The item IDs of messages get the new process number. */
  newProcess(): void {
    this.proc += 1;
    this.turn = null;
    this.parkStopping = false;
    this.pendingPrompts = [];
    this.pendingSteers = [];
    this.openCompaction = null;
    this.tools.clear();
    this.texts.clear();
    this.requests.clear();
    this.subagentMessages.clear();
  }

  // ------------------------------------------------------------ output

  private flush(): TaggedEvent[] {
    const out = this.out;
    this.out = [];
    return out;
  }

  private emit(event: AdapterEvent): void {
    this.out.push({ promptId: this.turn?.promptId ?? null, event });
  }

  private upsert(item: Item): void {
    if (item.kind === "subagent") this.subagents.set(item.id, item);
    if (item.kind === "background_job") this.jobs.set(item.id, item);
    this.emit({ type: "item.upsert", item });
  }

  // ------------------------------------------------------------ turns

  private startTurn(prompt: PendingPrompt | null, origin: "prompt" | "agent"): void {
    const turnId = prompt ? `proc${this.proc}/${prompt.commandId}` : `proc${this.proc}/agent-${++this.agentTurns}`;
    this.turn = { turnId, promptId: prompt?.promptId ?? null, origin, commandId: prompt?.commandId, interrupted: false, stopReason: "end" };
    this.emit({ type: "turn.started", turnId, origin, ...(prompt ? { promptId: prompt.promptId } : {}) });
  }

  /** Close the open tool calls, texts, and requests, then send the one end event. */
  private endTurn(end: AdapterEvent, toolStatus: "canceled" | "failed"): void {
    for (const [id, text] of this.texts) {
      if (!text.closed) this.closeText(id, text.text);
    }
    for (const tool of this.tools.values()) {
      if (!tool.open) continue;
      tool.open = false;
      tool.item = { ...tool.item, status: toolStatus, error: "The turn ended before the tool call ended." };
      this.upsert(tool.item);
    }
    for (const id of [...this.requests.keys()]) {
      this.requests.delete(id);
      this.emit({ type: "request.closed", requestId: id, outcome: "canceled" });
    }
    this.emit(end);
    this.turn = null;
  }

  // ------------------------------------------------------------ messages from omp

  private handle(m: Json): void {
    switch (m.type) {
      case "agent_start":
        if (!this.turn) {
          const prompt = this.pendingPrompts.shift() ?? null;
          this.startTurn(prompt, prompt ? "prompt" : "agent");
        }
        return;
      case "agent_end":
        // A prompt turn ends with `prompt_result`. A turn that omp started itself ends here.
        if (this.turn && this.turn.origin === "agent") this.endTurn({ type: "turn.completed", turnId: this.turn.turnId, stopReason: this.turn.stopReason }, "failed");
        return;
      case "prompt_result":
        return this.promptResult(m);
      case "session_settled":
        this.emit({ type: "session.settled" });
        return;
      case "response":
        return this.response(m);
      case "message_start":
      case "message_update":
      case "message_end":
      case "tool_execution_start":
      case "tool_execution_end":
        return this.agentEvent(m, null);
      case "subagent_event":
        if (m.payload?.event) this.agentEvent(m.payload.event, String(m.payload.id));
        return;
      case "subagent_lifecycle":
        return this.subagentLifecycle(m.payload ?? {});
      case "subagent_progress":
        return this.subagentProgress(m.payload ?? {});
      case "extension_ui_request":
        return this.uiRequestOpened(m);
      case "thinking_level_changed":
        if (typeof m.thinkingLevel === "string") this.setConfig({ thinking: m.thinkingLevel });
        return;
      case "notice":
        if (typeof m.message === "string") this.emit({ type: "notice", level: m.level === "warning" || m.level === "error" ? m.level : "info", message: m.message });
        return;
      case "auto_retry_start":
        // [not verified] No recording has a retry.
        this.emit({ type: "notice", level: "warning", message: `omp tries the model call again (${m.attempt}/${m.maxAttempts}): ${m.errorMessage ?? ""}`.trim() });
        return;
      case "auto_compaction_start": {
        // [not verified] No recording has a compaction.
        const id = `proc${this.proc}/compaction-${++this.compactions}`;
        this.openCompaction = id;
        this.upsert({ kind: "compaction", id, status: "running" });
        return;
      }
      case "auto_compaction_end": {
        const id = this.openCompaction ?? `proc${this.proc}/compaction-${++this.compactions}`;
        this.openCompaction = null;
        this.upsert({ kind: "compaction", id, status: "completed" });
        if (m.errorMessage) this.emit({ type: "notice", level: "warning", message: `The compaction failed: ${m.errorMessage}` });
        return;
      }
      default:
        // ready, turn_start, turn_end, tool_execution_update, tool_stream_update, queue_update, available_commands_update,
        // advisor_cost_changed: no event. The bridge reads `ready` itself.
        return;
    }
  }

  private promptResult(m: Json): void {
    const commandId = String(m.id ?? "");
    let turn = this.turn;
    if (!turn || turn.commandId !== commandId) {
      // The prompt ended with no agent run (for example a slash command). Start its turn now, so it gets one end event.
      const index = this.pendingPrompts.findIndex((p) => p.commandId === commandId);
      if (index < 0) return;
      const [prompt] = this.pendingPrompts.splice(index, 1);
      if (turn) this.endTurn({ type: "turn.completed", turnId: turn.turnId, stopReason: turn.stopReason }, "failed");
      this.startTurn(prompt!, "prompt");
      turn = this.turn!;
    }
    if (m.status === "completed") this.endTurn({ type: "turn.completed", turnId: turn.turnId, stopReason: turn.stopReason }, "failed");
    else if (m.status === "aborted") this.endTurn({ type: "turn.canceled", turnId: turn.turnId }, "canceled");
    else this.endTurn({ type: "turn.failed", turnId: turn.turnId, message: errorText(m.error ?? m.errorMessage, `The prompt ended with the status ${m.status}.`), ...(m.status ? { code: String(m.status) } : {}) }, "failed");
  }

  private response(m: Json): void {
    if (m.success === false) {
      const index = this.pendingPrompts.findIndex((p) => p.commandId === m.id);
      if (index >= 0) {
        // [not verified] omp refused the prompt. The prompt gets a turn with one end event.
        const [prompt] = this.pendingPrompts.splice(index, 1);
        const previous = this.turn;
        this.turn = null;
        this.startTurn(prompt!, "prompt");
        this.endTurn({ type: "turn.failed", turnId: this.turn!.turnId, message: errorText(m.error, "omp refused the prompt.") }, "failed");
        this.turn = previous;
        return;
      }
      this.emit({ type: "notice", level: "error", message: `The omp command ${m.command ?? m.id} failed: ${m.error ?? "no message"}` });
      return;
    }
    const data: Json = m.data ?? {};
    switch (m.command) {
      case "get_state":
        if (data.model) this.setConfig({ model: modelId(data.model) });
        if (typeof data.thinkingLevel === "string") this.setConfig({ thinking: data.thinkingLevel });
        this.setNative(data);
        if (Array.isArray(data.todoPhases) && data.todoPhases.length > 0) this.todo(data.todoPhases);
        this.contextUsage(data.contextUsage, data.model?.contextWindow);
        return;
      case "get_available_models": {
        const list: Json[] = Array.isArray(data.models) ? data.models : Array.isArray(data) ? data : [];
        this.setConfig({
          models: list.map((model) => ({
            id: modelId(model),
            label: String(model.name ?? model.id),
            ...(Array.isArray(model.thinking?.efforts) ? { effortLevels: model.thinking.efforts as string[] } : {}),
          })),
        });
        return;
      }
      case "set_model":
        if (data.id) this.setConfig({ model: modelId(data) });
        return;
      case "get_available_thinking_levels":
        if (Array.isArray(data.levels)) this.setConfig({ thinkingLevels: data.levels });
        return;
      case "get_session_stats": {
        this.setNative(data);
        const tokens: Json = data.tokens ?? {};
        this.emit({
          type: "usage", scope: "session",
          ...num("inputTokens", tokens.input), ...num("outputTokens", tokens.output),
          ...num("cacheReadTokens", tokens.cacheRead), ...num("cacheWriteTokens", tokens.cacheWrite),
          ...num("costUsd", data.cost),
          ...num("contextUsed", data.contextUsage?.tokens), ...num("contextSize", data.contextUsage?.contextWindow),
        });
        return;
      }
      default:
        return;
    }
  }

  /**
   * The context usage of `get_state`. `modelWindow` is the context window of the model now (after the
   * modelOverrides of models.yml, thus the limit of SAND_MAX_CONTEXT_WINDOW). The meter then has the size of
   * the window also before the first turn and after a change of the model.
   */
  private contextUsage(usage: Json | undefined, modelWindow?: unknown): void {
    const size = typeof usage?.contextWindow === "number" ? usage.contextWindow : modelWindow;
    if (usage && typeof usage.tokens === "number") {
      this.emit({ type: "usage", scope: "session", contextUsed: usage.tokens, ...num("contextSize", size) });
    } else if (typeof size === "number" && size > 0) {
      this.emit({ type: "usage", scope: "session", contextSize: size });
    }
  }

  private setConfig(change: Partial<SessionConfigState>): void {
    const next: SessionConfigState = { ...this.config, ...change };
    const json = JSON.stringify(next);
    this.config = next;
    if (json === this.configJson) return;
    this.configJson = json;
    this.emit({ type: "config.changed", config: next });
  }

  private setNative(data: Json): void {
    if (typeof data.sessionId !== "string") return;
    const native = { harness: "omp", version: 1 as const, data: { sessionId: data.sessionId, sessionFile: data.sessionFile } };
    const json = JSON.stringify(native);
    if (json === this.nativeJson) return;
    this.nativeJson = json;
    this.emit({ type: "native.changed", native });
  }

  // ------------------------------------------------------------ agent events (the main agent and the subagents)

  /** The item ID of a content block of a message. `sub` is the subagent ID, or null for the main agent. */
  private blockId(m: Json, sub: string | null, index: number): string {
    if (sub) return `${sub}/m${this.subagentMessages.get(sub) ?? 0}/${index}`;
    return `proc${this.proc}/${m.messageId ?? "msg"}/${index}`;
  }

  private agentEvent(m: Json, sub: string | null): void {
    switch (m.type) {
      case "message_start":
        if (sub && m.message?.role === "assistant") this.subagentMessages.set(sub, (this.subagentMessages.get(sub) ?? 0) + 1);
        return;
      case "message_update":
        return this.messageUpdate(m, sub);
      case "message_end":
        return this.messageEnd(m, sub);
      case "tool_execution_start":
        return this.toolStart(m, sub);
      case "tool_execution_end":
        return this.toolEnd(m, sub);
      default:
        return;
    }
  }

  private messageUpdate(m: Json, sub: string | null): void {
    const e: Json = m.assistantMessageEvent ?? {};
    const index = Number(e.contentIndex ?? 0);
    switch (e.type) {
      case "text_delta":
      case "thinking_delta": {
        // The converter does not show the text of a subagent: the contract has no parent for a text item.
        if (sub || typeof e.delta !== "string" || e.delta === "") return;
        const id = this.blockId(m, sub, index);
        const kind = e.type === "text_delta" ? "assistant" : "reasoning";
        const state = this.texts.get(id) ?? { kind, text: "", closed: false };
        state.text += e.delta;
        this.texts.set(id, state);
        this.emit({ type: "item.text.delta", itemId: id, kind, text: e.delta });
        return;
      }
      case "text_end":
      case "thinking_end": {
        if (sub) return;
        const id = this.blockId(m, sub, index);
        const kind = e.type === "text_end" ? "assistant" : "reasoning";
        const text = typeof e.content === "string" ? e.content : (this.texts.get(id)?.text ?? "");
        if (!this.texts.has(id)) this.texts.set(id, { kind, text: "", closed: false });
        this.closeText(id, text);
        return;
      }
      case "toolcall_end":
        if (e.toolCall?.id) this.toolAnnounced(e.toolCall, sub);
        return;
      default:
        return;
    }
  }

  private closeText(id: string, text: string): void {
    const state = this.texts.get(id);
    if (!state || state.closed) return;
    state.closed = true;
    if (text === "" && state.text === "") return;
    this.upsert(state.kind === "assistant" ? { kind: "assistant_message", id, text } : { kind: "reasoning", id, text });
  }

  private messageEnd(m: Json, sub: string | null): void {
    const message: Json = m.message ?? {};
    if (message.role === "user" && !sub) return this.userMessage(m);
    if (message.role !== "assistant") return;
    const content: Json[] = Array.isArray(message.content) ? message.content : [];
    content.forEach((block, index) => {
      if (block.type === "toolCall" && block.id) {
        if (!this.tools.has(block.id)) this.toolAnnounced(block, sub);
        return;
      }
      if (sub) return;
      if (block.type !== "text" && block.type !== "thinking") return;
      const id = this.blockId(m, sub, index);
      const text = block.type === "text" ? String(block.text ?? "") : String(block.thinking ?? "");
      const state = this.texts.get(id);
      if (state && state.closed) return;
      if (!state) this.texts.set(id, { kind: block.type === "text" ? "assistant" : "reasoning", text: "", closed: false });
      this.closeText(id, text);
    });
    if (!sub && this.turn) {
      if (message.stopReason === "length") this.turn.stopReason = "max_tokens";
      else if (message.stopReason === "stop" || message.stopReason === "toolUse") this.turn.stopReason = "end";
    }
    if (message.stopReason === "error" && message.errorMessage) this.emit({ type: "notice", level: "error", message: String(message.errorMessage) });
    const usage: Json | undefined = message.usage;
    if (usage && (usage.totalTokens ?? 0) > 0) {
      this.emit({
        type: "usage", scope: "call",
        ...(message.model ? { model: message.provider ? `${message.provider}/${message.model}` : String(message.model) } : {}),
        ...num("inputTokens", usage.input), ...num("outputTokens", usage.output),
        ...num("cacheReadTokens", usage.cacheRead), ...num("cacheWriteTokens", usage.cacheWrite),
        ...num("costUsd", usage.cost?.total),
      });
    }
  }

  private userMessage(m: Json): void {
    const message: Json = m.message;
    if (message.synthetic || (message.attribution && message.attribution !== "user")) return;
    const text = textOf(message.content);
    let promptId: string | undefined;
    if (message.steering) promptId = this.pendingSteers.shift()?.promptId;
    else promptId = this.turn?.promptId ?? undefined;
    const id = `proc${this.proc}/${m.messageId ?? `user-${++this.order}`}`;
    this.upsert({ kind: "user_message", id, text, ...(promptId ? { promptId } : {}) });
  }

  // ------------------------------------------------------------ tool calls

  /** The model wrote a tool call. The converter shows it now: a question of the `ask` tool comes before `tool_execution_start`. */
  private toolAnnounced(call: Json, sub: string | null): void {
    const id = String(call.id);
    if (this.tools.has(id)) return;
    const raw: Json = { ...(call.arguments ?? {}) };
    const said = typeof raw.i === "string" ? raw.i : call.intent;
    delete raw.i;
    const { name, args, intent } = resolveTool(String(call.name), raw, said);
    const item: ToolCallItem = {
      kind: "tool_call", id, name, status: "running", detail: toolDetail(name, args, intent),
      ...(sub ? { parentItemId: sub } : {}),
    };
    this.tools.set(id, { item, raw: String(call.name), args, intent, open: true, order: ++this.order });
    this.upsert(item);
  }

  private toolStart(m: Json, sub: string | null): void {
    const id = String(m.toolCallId);
    const { name, args, intent } = resolveTool(String(m.toolName), m.args ?? {}, m.intent);
    const state = this.tools.get(id);
    const item: ToolCallItem = {
      kind: "tool_call", id, name, status: "running", detail: toolDetail(name, args, intent),
      ...(sub ? { parentItemId: sub } : {}),
    };
    this.tools.set(id, { item, raw: String(m.toolName), args, intent, open: true, order: ++this.order });
    if (state && JSON.stringify(state.item) === JSON.stringify(item)) return;
    this.upsert(item);
  }

  private toolEnd(m: Json, sub: string | null): void {
    const id = String(m.toolCallId);
    const state = this.tools.get(id);
    // The state has the resolved tool (a device or gateway call); without it, resolve the name alone.
    const name = state?.item.name ?? resolveTool(String(m.toolName), m.args ?? {}).name;
    const args = state?.args ?? resolveTool(String(m.toolName), m.args ?? {}).args;
    const result: Json = m.result ?? {};
    const isError = m.isError === true;
    let status: RunStatus = "completed";
    if (isError) status = this.turn?.interrupted ? "canceled" : "failed";
    const item: ToolCallItem = {
      kind: "tool_call", id, name, status, detail: toolDetail(name, args, state?.intent, result),
      ...(isError ? { error: textOf(result.content) || "The tool call failed." } : {}),
      ...(sub ? { parentItemId: sub } : {}),
    };
    this.tools.set(id, { item, raw: state?.raw ?? String(m.toolName), args, intent: state?.intent, open: false, order: state?.order ?? ++this.order });
    this.upsert(item);
    const details: Json = result.details ?? {};
    if (name === "todo" && Array.isArray(details.phases)) this.todo(details.phases);
    if (details.async?.type === "bash" && details.async.jobId && details.async.state === "running") {
      this.upsert({ kind: "background_job", id: `proc${this.proc}/${details.async.jobId}`, label: String(args.command ?? details.async.jobId), parentItemId: id, status: "running" });
    }
    if (Array.isArray(details.jobs)) {
      for (const job of details.jobs as Json[]) {
        const jobId = `proc${this.proc}/${job.id}`;
        const known = this.jobs.get(jobId);
        if (!known) continue;
        const next: BackgroundJobItem = { ...known, status: jobStatus(job.status) };
        if (next.status !== known.status) this.upsert(next);
      }
    }
  }

  private todo(phases: Json[]): void {
    const entries: Extract<Item, { kind: "todo" }>["entries"] = [];
    for (const phase of phases) {
      for (const task of Array.isArray(phase.tasks) ? phase.tasks : []) {
        const status = task.status === "completed" || task.status === "done" ? "completed" : task.status === "in_progress" ? "in_progress" : "pending";
        entries.push({ text: String(task.content ?? ""), ...(phase.name ? { group: String(phase.name) } : {}), status });
      }
    }
    this.upsert({ kind: "todo", id: "todo", entries });
  }

  // ------------------------------------------------------------ subagents

  private subagentLifecycle(p: Json): void {
    if (!p.id) return;
    const id = String(p.id);
    const known = this.subagents.get(id);
    const status: RunStatus = p.status === "started" ? "running" : p.status === "completed" ? "completed" : p.status === "failed" ? "failed" : "canceled";
    const item: SubagentItem = {
      kind: "subagent", id, status,
      ...(p.agent ? { agent: String(p.agent) } : {}),
      ...(p.description ? { title: String(p.description) } : known?.title ? { title: known.title } : {}),
      ...(p.parentToolCallId ? { parentItemId: String(p.parentToolCallId) } : {}),
      ...(p.sessionFile ? { native: { harness: "omp", version: 1 as const, data: { subagentId: id, sessionFile: p.sessionFile } } } : {}),
    };
    if (known && JSON.stringify(known) === JSON.stringify(item)) return;
    this.upsert(item);
  }

  private subagentProgress(p: Json): void {
    const id = p.progress?.id;
    const description = p.progress?.description;
    if (!id || typeof description !== "string") return;
    const known = this.subagents.get(String(id));
    if (!known || known.title === description) return;
    this.upsert({ ...known, title: description });
  }

  // ------------------------------------------------------------ approvals and questions

  /** The tool call that an approval is for: the last open tool call with the tool name of the title, else the last open tool call. */
  /**
   * The tool call of an approval. An omp approval has no tool call ID, thus parallel calls need a match:
   *   1. Only open calls with the tool name, and no call that an open request has already.
   *   2. The call whose argument text is in the approval text (for example "Command: ls -la").
   *   3. Else the oldest call: omp asks in the sequence of the calls. [not verified] No recording has parallel approvals.
   * No candidate: no link. A wrong link is worse than no link.
   */
  private toolForApproval(toolName: string | undefined, text = ""): string | undefined {
    const linked = new Set([...this.requests.values()].map((r) => r.request.toolCallItemId).filter(Boolean));
    const candidates = [...this.tools.values()]
      .filter((t) => t.open && !linked.has(t.item.id) && (toolName === undefined || t.item.name === toolName || t.raw === toolName))
      .sort((a, b) => a.order - b.order);
    const detail = text.split("\n").slice(1).join("\n");
    if (detail && candidates.length > 1) {
      const score = (t: ToolState) => argumentTexts(t.args).filter((value) => detail.includes(value)).reduce((sum, value) => sum + value.length, 0);
      const best = candidates.reduce((top, t) => (score(t) > score(top) ? t : top), candidates[0]!);
      if (score(best) > 0) return best.item.id;
    }
    return candidates[0]?.item.id;
  }

  private uiRequestOpened(m: Json): void {
    const method = String(m.method ?? "");
    if (method === "cancel") {
      const targetId = typeof m.targetId === "string" ? m.targetId : "";
      if (this.requests.delete(targetId)) this.emit({ type: "request.closed", requestId: targetId, outcome: "canceled" });
      return;
    }
    if (method === "notify") {
      // [not verified] No recording has a notify request.
      if (typeof m.message === "string") this.emit({ type: "notice", level: m.notifyType === "warning" || m.notifyType === "error" ? m.notifyType : "info", message: m.message });
      return;
    }
    if (!["select", "confirm", "input", "editor", "ask"].includes(method)) return; // setWidget, setStatus, setTitle: no event
    const omp: OmpUiRequest = {
      id: String(m.id), method,
      ...(typeof m.title === "string" ? { title: m.title } : {}),
      ...(typeof m.message === "string" ? { message: m.message } : {}),
      ...(Array.isArray(m.options) ? { options: m.options } : {}),
      ...(Array.isArray(m.questions) ? { questions: m.questions } : {}),
      ...(typeof m.selectionMarker === "string" ? { selectionMarker: m.selectionMarker } : {}),
      ...(Array.isArray(m.checkedIndices) ? { checkedIndices: m.checkedIndices.filter((i): i is number => typeof i === "number") } : {}),
      ...(typeof m.markableCount === "number" ? { markableCount: m.markableCount } : {}),
      ...(typeof m.prefill === "string" ? { prefill: m.prefill } : {}),
    };
    const title = omp.title ?? omp.message ?? "";
    const labels = (omp.options ?? []).map(optionLabel);
    const approval = /^Allow tool: ([^\n]+)/.exec(title);
    let request: AgentRequest;
    if (method === "select" && approval && labels.some((o) => /^approve/i.test(o))) {
      const tool = this.toolForApproval(approval[1]!.trim(), title);
      request = { id: omp.id, kind: "permission", title, options: labels, ...(tool ? { toolCallItemId: tool } : {}) };
    } else if (method === "confirm") {
      // [not verified] No recording has a confirm request.
      const tool = this.toolForApproval(undefined, [omp.title ?? "", omp.message ?? ""].join("\n"));
      request = { id: omp.id, kind: "permission", title: [omp.title, omp.message].filter(Boolean).join("\n"), ...(tool ? { toolCallItemId: tool } : {}) };
    } else if (method === "ask") {
      // [not verified] No recording has an ask request with several questions.
      const tool = this.openToolNamed("ask");
      request = {
        id: omp.id, kind: "question", title: title || "Questions",
        questions: (omp.questions ?? []).map((q) => ({
          id: String(q.id), text: String(q.question ?? q.header ?? ""), ...(q.header ? { header: String(q.header) } : {}),
          options: (q.options ?? []).map((o) => o.label), multiSelect: q.multiSelect === true,
        })),
        ...(tool ? { toolCallItemId: tool } : {}),
      };
    } else {
      const auto = this.planStep(omp, labels);
      if (auto !== undefined) {
        this.autoReplies.push({ type: "extension_ui_response", id: omp.id, value: auto });
        return;
      }
      const checkbox = method === "select" && omp.selectionMarker === "checkbox";
      // The rows after the markable rows are actions ("Done selecting"): the answer of the card ends the field.
      const choices = checkbox ? labels.slice(0, markableOf(omp, labels)) : labels;
      const other = choices.some((o) => OTHER_OPTION.test(o)) || method === "input" || method === "editor";
      const options = choices.filter((o) => !OTHER_OPTION.test(o));
      const tool = this.openToolNamed("ask");
      if (tool) {
        // A select while the `ask` tool runs is a question of that tool.
        const defaults = checkbox
          ? (omp.checkedIndices ?? []).map((i) => choices[i]).filter((o): o is string => o !== undefined && !OTHER_OPTION.test(o))
          : method === "editor" && omp.prefill ? [omp.prefill] : [];
        const optional = method === "input" || method === "editor" || (checkbox && labels.length > choices.length);
        request = {
          id: omp.id, kind: "question", title, toolCallItemId: tool, allowOther: other,
          questions: [{
            id: omp.id, text: title, options, multiSelect: checkbox,
            ...(defaults.length ? { defaults } : {}), ...(optional ? { optional: true } : {}),
          }],
        };
      } else {
        request = { id: omp.id, kind: "choice", title, options, ...(other ? { allowOther: true } : {}) };
      }
    }
    this.requests.set(omp.id, { request, omp });
    this.emit({ type: "request.opened", request });
  }

  private openToolNamed(name: string): string | undefined {
    return [...this.tools.values()].filter((t) => t.open && (t.item.name === name || t.raw === name)).sort((a, b) => b.order - a.order)[0]?.item.id;
  }
}

/** The string values of the arguments of a tool call (3 characters or more), for the match of an approval. */
function argumentTexts(args: Json): string[] {
  const out: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") {
      if (value.trim().length >= 3) out.push(value.trim());
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(args);
  return out;
}

function modelId(model: Json): string {
  return model.provider ? `${model.provider}/${model.id}` : String(model.id);
}

function jobStatus(status: unknown): RunStatus {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "running" || status === "pending") return "running";
  return "canceled";
}

/** A field with a number, or no field. */
function num<K extends string>(key: K, value: unknown): { [P in K]?: number } {
  return typeof value === "number" && Number.isFinite(value) ? ({ [key]: value } as { [P in K]?: number }) : {};
}
