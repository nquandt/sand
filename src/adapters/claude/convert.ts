/**
 * The converter of the Claude Code chat adapter (docs/ui-architecture.md, sections 7 and 8).
 *
 * It changes the messages of the Claude Agent SDK `query()` into adapter events. The messages of
 * `claude -p --output-format stream-json` are the same messages, thus the converter also serves the
 * stream-json fallback. The converter does no I/O. The bridge gives it each message and each
 * `canUseTool` callback, and it tells the converter about its own commands (prompt, steer, interrupt).
 *
 * The converter does not import the SDK (open item 17: the license). It reads plain objects.
 *
 * The rules:
 * - Exactly one end event for each turn. Before it, the converter closes the open requests and the
 *   open tool calls.
 * - A turn that Claude Code starts itself (a subagent or a background task ended) gets
 *   `origin: "agent"`. Its `result` does not end a user turn.
 * - The item IDs come from Claude Code: the tool use ID for a tool call, `<message ID>:<block index>`
 *   for text and thinking, the task ID for a subagent and a background job.
 */
import type {
  AdapterEvent, AgentRequest, ApprovalMode, Capability, Item, NativeHandle, RequestDecision, SessionConfigState, ToolDetail,
} from "../../contract/session.ts";

/**
 * The capabilities of the Claude Code adapter (spike 0.2, table 9, row 11).
 * Not declared, because no recording shows them: `prompt.queue`, `prompt.image`, `compaction`, `plan.approval`.
 * The converter maps compaction and ExitPlanMode, but these maps are [not verified].
 */
export const CLAUDE_CAPABILITIES: readonly Capability[] = [
  "prompt.steer", "session.resume", "session.configure",
  "permission", "question", "todo", "subagent", "subagent.events",
  "usage.tokens", "usage.context", "background_jobs",
];

/** The permission modes of Claude Code. The ACP adapter shows the same list (spike 0.2). */
export const CLAUDE_MODES: readonly string[] = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];
/** Claude Code's unrestricted sandbox mode is the native equivalent of auto; default is prompt-driven Ask. */
export function claudePermissionModeForApproval(mode: ApprovalMode): "bypassPermissions" | "default" {
  return mode === "auto" ? "bypassPermissions" : "default";
}

export const CLAUDE_HARNESS = "claude";

type Obj = Record<string, unknown>;

/** The data of one `canUseTool` callback (SDK) or one `can_use_tool` control request (stream-json). */
export interface ClaudePermissionContext {
  toolName: string;
  input: Obj;
  /** SDK `options.suggestions`, stream-json `permission_suggestions`. */
  suggestions?: unknown[];
  toolUseID?: string;
  /** SDK `options.requestId`, stream-json `request_id`. */
  requestId?: string;
  displayName?: string;
  description?: string;
  blockedPath?: string;
}

/** The value that `canUseTool` returns (SDK `PermissionResult`), typed here. */
export type CanUseToolResult =
  | { behavior: "allow"; updatedInput: Obj; updatedPermissions?: unknown[]; toolUseID?: string }
  | { behavior: "deny"; message: string; toolUseID?: string };

/** One entry of SDK `supportedModels()`, or of `models` in the stream-json `initialize` answer. */
export interface ClaudeModelInfo {
  value: string;
  displayName?: string;
  resolvedModel?: string;
  supportedEffortLevels?: string[];
}

/** Makes the user message that the bridge gives to `query()` (or writes to stdin for stream-json). A steer uses the priority `next`. */
export function claudeUserMessage(text: string, priority?: "next"): Obj {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, ...(priority ? { priority } : {}) };
}

/**
 * Changes a decision of the user into the result of `canUseTool`.
 * - `allow_session`: the suggestions of Claude Code, each with the destination `session`.
 *   The adapter does not write rules to the settings files.
 * - `answer` for AskUserQuestion: `updatedInput.answers` maps the question text to the labels, joined with ", ".
 */
export function decisionToCanUseToolResult(decision: RequestDecision, ctx: ClaudePermissionContext): CanUseToolResult {
  const id = ctx.toolUseID ? { toolUseID: ctx.toolUseID } : {};
  switch (decision.type) {
    case "deny":
      return { behavior: "deny", message: decision.message ?? "The user denied this action.", ...id };
    case "allow_session":
      return {
        behavior: "allow", updatedInput: ctx.input,
        updatedPermissions: (ctx.suggestions ?? []).map((s) => ({ ...(s as Obj), destination: "session" })),
        ...id,
      };
    case "answer": {
      if (ctx.toolName !== "AskUserQuestion") return { behavior: "allow", updatedInput: ctx.input, ...id };
      const answers: Record<string, string> = {};
      questionsOf(ctx.input).forEach((q, i) => { answers[str(q.question)] = (decision.values[i] ?? []).join(", "); });
      return { behavior: "allow", updatedInput: { ...ctx.input, answers }, ...id };
    }
    default:
      return { behavior: "allow", updatedInput: ctx.input, ...id };
  }
}

/** Changes a recorded `canUseTool` result back into a decision. The fixture script uses it. */
export function canUseToolResultToDecision(result: CanUseToolResult, ctx: ClaudePermissionContext): RequestDecision {
  if (result.behavior === "deny") return { type: "deny", message: result.message };
  if (ctx.toolName === "AskUserQuestion") {
    const answers = (result.updatedInput.answers ?? {}) as Record<string, string>;
    return { type: "answer", values: questionsOf(ctx.input).map((q) => splitAnswer(answers[str(q.question)])) };
  }
  return result.updatedPermissions?.length ? { type: "allow_session" } : { type: "allow_once" };
}

interface Turn { id: string; origin: "prompt" | "agent"; promptId?: string; interrupting: boolean }
interface ToolState { item: Extract<Item, { kind: "tool_call" }>; input: Obj }
interface OpenRequest { ctx: ClaudePermissionContext; request: AgentRequest }
type Job = Extract<Item, { kind: "subagent" | "background_job" }>;
type Todo = { id: string; text: string; status: "pending" | "in_progress" | "completed" };

export class ClaudeSdkConverter {
  private turn: Turn | null = null;
  private pending: { promptId: string; text: string }[] = [];
  private tools = new Map<string, ToolState>();
  private requests = new Map<string, OpenRequest>();
  private blockCount = new Map<string, number>();
  private streamMsgId: string | null = null;
  private streamBlocks = new Map<number, { itemId: string; kind: "assistant" | "reasoning" }>();
  /** The Agent tool use ID to the item ID of its subagent (the task ID). */
  private taskOwner = new Map<string, string>();
  private jobs = new Map<string, Job>();
  private todos: Todo[] = [];
  private sessionId: string | undefined;
  private config: SessionConfigState = { models: [], modes: [...CLAUDE_MODES] };
  private lastConfig = "";
  private lastModel: string | undefined;
  private compactionId: string | undefined;
  private agentTurns = 0;

  /** The prompt of the open turn, or null for an agent turn or no turn. */
  get promptId(): string | null {
    return this.turn?.origin === "prompt" ? this.turn.promptId ?? null : null;
  }

  /** True while a turn is open. */
  get busy(): boolean {
    return this.turn !== null;
  }

  // ------------------------------------------------------------ the commands of the bridge

  /** The bridge gave a prompt to Claude Code. With no open turn, the turn starts now. Else the prompt waits. */
  promptSent(promptId: string, text: string): AdapterEvent[] {
    this.pending.push({ promptId, text });
    return this.turn ? [] : this.startPending();
  }

  /** The bridge sent a steer (priority `next`). It goes into the open turn. With no open turn, it is a prompt. */
  steer(promptId: string, text: string): AdapterEvent[] {
    if (!this.turn) return this.promptSent(promptId, text);
    return [upsert({ kind: "user_message", id: `user-${promptId}`, text, promptId })];
  }

  /** The bridge called `interrupt()`. The `result` that comes next ends the turn as canceled. */
  interrupt(): AdapterEvent[] {
    if (this.turn) this.turn.interrupting = true;
    return [];
  }

  /** The answer of `supportedModels()` (SDK) or `models` of the `initialize` answer (stream-json). */
  models(list: ClaudeModelInfo[]): AdapterEvent[] {
    this.config.models = list.map((m) => ({
      id: m.value, label: m.displayName ?? m.value,
      ...(m.resolvedModel ? { resolved: m.resolvedModel } : {}),
      ...(m.supportedEffortLevels ? { effortLevels: m.supportedEffortLevels } : {}),
    }));
    return this.configEvent();
  }

  /** `setModel()` is done. `model` is the value that the bridge sent (an alias or a full ID). */
  modelSet(model: string): AdapterEvent[] {
    this.config.model = model;
    return this.configEvent();
  }

  /** The answer of `getContextUsage()` (SDK) or `get_context_usage` (stream-json). */
  contextUsage(data: unknown): AdapterEvent[] {
    const d = obj(data);
    return [{
      type: "usage", scope: "session",
      ...(typeof d.model === "string" ? { model: d.model } : this.lastModel ? { model: this.lastModel } : {}),
      ...(num(d.totalTokens) !== undefined ? { contextUsed: num(d.totalTokens) } : {}),
      ...(num(d.maxTokens) !== undefined ? { contextSize: num(d.maxTokens) } : {}),
    }];
  }

  /**
   * A `canUseTool` callback. AskUserQuestion becomes a `question` request, ExitPlanMode a `plan`
   * request, all other tools a `permission` request. Give the answer of the user to `resolve()`.
   */
  canUseTool(ctx: ClaudePermissionContext): { requestId: string; events: AdapterEvent[] } {
    const requestId = ctx.requestId ?? ctx.toolUseID ?? `request-${this.requests.size + 1}`;
    const request: AgentRequest = { id: requestId, ...(ctx.toolUseID ? { toolCallItemId: ctx.toolUseID } : {}), ...requestBody(ctx) };
    this.requests.set(requestId, { ctx, request });
    return { requestId, events: [...this.ensureTurn(undefined), { type: "request.opened", request }] };
  }

  /** The answer of the user to a request. It gives the events and the value that `canUseTool` returns. */
  resolve(requestId: string, decision: RequestDecision): { events: AdapterEvent[]; result: CanUseToolResult | null } {
    const open = this.requests.get(requestId);
    if (!open) return { events: [], result: null };
    this.requests.delete(requestId);
    const outcome = decision.type === "deny" ? "denied" : decision.type === "answer" ? "answered" : "allowed";
    return { events: [{ type: "request.closed", requestId, outcome }], result: decisionToCanUseToolResult(decision, open.ctx) };
  }

  /** The Claude Code process stopped. Closes the open turn with exactly one end event. */
  processExited(code: number | null, message?: string): AdapterEvent[] {
    const out: AdapterEvent[] = [...this.closeOpen("canceled", true)];
    if (this.turn) {
      const t = this.turn;
      out.push(t.interrupting
        ? { type: "turn.canceled", turnId: t.id }
        : { type: "turn.failed", turnId: t.id, message: message ?? `Claude Code stopped (code ${code})`, code: "process_exited" });
    }
    for (const job of this.jobs.values()) if (job.status === "running") out.push(upsert(this.setJob(job.id, "canceled")!));
    out.push({ type: "runtime.exited", code, ...(message ? { message } : {}) });
    this.turn = null;
    this.pending = [];
    this.tools.clear();
    this.blockCount.clear();
    this.streamMsgId = null;
    this.streamBlocks.clear();
    this.compactionId = undefined;
    return out;
  }

  // ------------------------------------------------------------ the messages of Claude Code

  /** One message of `query()`, or one line of stream-json. Unknown messages give no events. */
  push(msg: unknown): AdapterEvent[] {
    const m = obj(msg);
    switch (m.type) {
      case "system": return this.system(m);
      case "stream_event": return this.stream(m);
      case "assistant": return this.assistant(m);
      case "user": return this.user(m);
      case "result": return this.result(m);
      default: return [];
    }
  }

  private system(m: Obj): AdapterEvent[] {
    switch (m.subtype) {
      case "init": {
        const out: AdapterEvent[] = [];
        const sid = str(m.session_id);
        if (sid && sid !== this.sessionId) {
          this.sessionId = sid;
          const native: NativeHandle = { harness: CLAUDE_HARNESS, version: 1, data: { sessionId: sid } };
          out.push({ type: "native.changed", native });
        }
        const model = str(m.model);
        if (model && model !== this.config.model && model !== this.resolvedOf(this.config.model)) this.config.model = model;
        if (typeof m.permissionMode === "string") this.config.mode = m.permissionMode;
        return [...out, ...this.configEvent()];
      }
      case "status": // [not verified] no recording has compaction
        if (m.status === "compacting" && !this.compactionId) {
          this.compactionId = `compaction-${str(m.uuid) || Date.now()}`;
          return [upsert({ kind: "compaction", id: this.compactionId, status: "running" })];
        }
        return [];
      case "compact_boundary": { // [not verified]
        const id = this.compactionId ?? `compaction-${str(m.uuid)}`;
        this.compactionId = undefined;
        return [upsert({ kind: "compaction", id, status: "completed" })];
      }
      case "task_started": return this.taskStarted(m);
      case "task_updated": {
        const status = obj(m.patch).status;
        return typeof status === "string" ? this.taskStatus(str(m.task_id), status) : [];
      }
      case "task_notification": return this.taskStatus(str(m.task_id), str(m.status));
      case "api_retry": // [not verified]
        return [{ type: "notice", level: "warning", message: `Claude Code retries the API request (attempt ${String(m.attempt ?? "?")}).` }];
      default: return [];
    }
  }

  private taskStarted(m: Obj): AdapterEvent[] {
    const id = str(m.task_id), toolUseId = str(m.tool_use_id);
    if (!id) return [];
    let job: Job | undefined;
    if (m.task_type === "local_agent") {
      if (toolUseId) this.taskOwner.set(toolUseId, id);
      job = {
        kind: "subagent", id, status: "running",
        ...(typeof m.subagent_type === "string" ? { agent: m.subagent_type } : {}),
        ...(typeof m.description === "string" ? { title: m.description } : {}),
        ...(toolUseId ? { parentItemId: toolUseId } : {}),
        native: { harness: CLAUDE_HARNESS, version: 1, data: { taskId: id } },
      };
    } else if (m.is_backgrounded === true) {
      // A foreground Bash command is also a task. Only a background task is a job.
      job = { kind: "background_job", id, label: str(m.description) || id, status: "running", ...(toolUseId ? { parentItemId: toolUseId } : {}) };
    }
    if (!job) return [];
    this.jobs.set(id, job);
    return [upsert(job)];
  }

  private taskStatus(id: string, status: string): AdapterEvent[] {
    const job = this.setJob(id, jobStatus(status));
    if (!job) return [];
    const out: AdapterEvent[] = [upsert(job)];
    if (!this.turn && !this.running()) out.push({ type: "session.settled" });
    return out;
  }

  private setJob(id: string, status: Job["status"]): Job | undefined {
    const job = this.jobs.get(id);
    if (!job || job.status === status) return undefined;
    const next = { ...job, status } as Job;
    this.jobs.set(id, next);
    return next;
  }

  private stream(m: Obj): AdapterEvent[] {
    if (m.parent_tool_use_id) return []; // the text of a subagent: see the report (no parentItemId on text items)
    const e = obj(m.event);
    switch (e.type) {
      case "message_start":
        this.streamMsgId = str(obj(e.message).id);
        this.streamBlocks.clear();
        return this.ensureTurn(str(m.uuid));
      case "content_block_start": {
        const type = obj(e.content_block).type, index = num(e.index);
        if (this.streamMsgId && index !== undefined && (type === "text" || type === "thinking"))
          this.streamBlocks.set(index, { itemId: `${this.streamMsgId}:${index}`, kind: type === "text" ? "assistant" : "reasoning" });
        return [];
      }
      case "content_block_delta": {
        const block = this.streamBlocks.get(num(e.index) ?? -1);
        const d = obj(e.delta);
        const text = d.type === "text_delta" ? str(d.text) : d.type === "thinking_delta" ? str(d.thinking) : "";
        if (!block || !text) return [];
        return [{ type: "item.text.delta", itemId: block.itemId, kind: block.kind, text }];
      }
      default: return [];
    }
  }

  private assistant(m: Obj): AdapterEvent[] {
    const message = obj(m.message);
    const msgId = str(message.id) || str(m.uuid);
    const parent = str(m.parent_tool_use_id) || undefined;
    const out: AdapterEvent[] = [...this.ensureTurn(str(m.uuid))];
    if (!parent && typeof message.model === "string") this.lastModel = message.model;
    if (typeof m.error === "string") out.push({ type: "notice", level: "error", message: `Claude Code: ${m.error}` }); // [not verified]
    for (const raw of arr(message.content)) {
      const block = obj(raw);
      const index = this.blockCount.get(msgId) ?? 0;
      this.blockCount.set(msgId, index + 1);
      if (block.type === "text" && !parent) out.push(upsert({ kind: "assistant_message", id: `${msgId}:${index}`, text: str(block.text) }));
      else if (block.type === "thinking" && !parent) out.push(upsert({ kind: "reasoning", id: `${msgId}:${index}`, text: str(block.thinking) }));
      else if (block.type === "tool_use") out.push(...this.toolStart(block, parent ? this.taskOwner.get(parent) ?? parent : undefined));
    }
    return out;
  }

  private toolStart(block: Obj, parentItemId: string | undefined): AdapterEvent[] {
    const id = str(block.id), name = str(block.name), input = obj(block.input);
    const item: ToolState["item"] = { kind: "tool_call", id, name, status: "running", detail: toolDetail(name, input), ...(parentItemId ? { parentItemId } : {}) };
    this.tools.set(id, { item, input });
    return [upsert(item)];
  }

  private user(m: Obj): AdapterEvent[] {
    if (m.isReplay) return [];
    const results = arr(obj(m.message).content).map(obj).filter((b) => b.type === "tool_result");
    if (!results.length) return []; // prompt echoes, the prompt of a subagent, "[Request interrupted ...]"
    const out: AdapterEvent[] = [...this.ensureTurn(str(m.uuid))];
    for (const r of results) out.push(...this.toolEnd(r, m.tool_use_result));
    return out;
  }

  private toolEnd(r: Obj, extra: unknown): AdapterEvent[] {
    const state = this.tools.get(str(r.tool_use_id));
    if (!state || state.item.status !== "running") return [];
    const text = contentText(r.content);
    const isError = r.is_error === true;
    const status = isError ? (this.turn?.interrupting ? "canceled" : "failed") : "completed";
    const item: ToolState["item"] = { ...state.item, status, detail: finishDetail(state.item.detail, text, extra, isError) };
    if (isError) item.error = text;
    state.item = item;
    const out: AdapterEvent[] = [upsert(item)];
    if (!isError) out.push(...this.todoFrom(item.name, state.input, text, extra));
    return out;
  }

  /** Claude Code has no to-do event. The list comes from TaskCreate, TaskUpdate, and TodoWrite. */
  private todoFrom(name: string, input: Obj, text: string, extra: unknown): AdapterEvent[] {
    if (name === "TaskCreate") {
      const id = str(obj(obj(extra).task).id) || /Task #(\S+) created/.exec(text)?.[1];
      if (!id) return [];
      this.todos.push({ id, text: str(input.subject) || str(input.description), status: "pending" });
    } else if (name === "TaskUpdate") {
      const id = str(input.taskId);
      const todo = this.todos.find((t) => t.id === id);
      if (!todo) return [];
      if (input.status === "deleted") this.todos = this.todos.filter((t) => t !== todo);
      else {
        if (typeof input.status === "string") todo.status = todoStatus(input.status);
        if (typeof input.subject === "string") todo.text = input.subject;
      }
    } else if (name === "TodoWrite") { // [not verified] TodoWrite was not in the tool list of 2.1.331
      this.todos = arr(input.todos).map(obj).map((t, i) => ({ id: String(i + 1), text: str(t.content), status: todoStatus(str(t.status)) }));
    } else return [];
    return [upsert({ kind: "todo", id: `todo-${this.sessionId ?? "session"}`, entries: this.todos.map(({ text, status }) => ({ text, status })) })];
  }

  private result(m: Obj): AdapterEvent[] {
    const kind = str(obj(m.origin).kind);
    const fromAgent = kind !== "" && kind !== "user";
    // A result of an agent turn while a user turn is open: the user turn continues.
    if (fromAgent && this.turn?.origin === "prompt") return [];
    const out: AdapterEvent[] = [];
    if (!this.turn) {
      if (fromAgent) out.push(...this.startAgent(str(m.uuid)));
      else out.push(...this.ensureTurn(str(m.uuid)));
    }
    const turn = this.turn!;
    const interrupted = turn.interrupting || str(m.terminal_reason).startsWith("aborted");
    out.push(...this.closeOpen(interrupted ? "canceled" : "failed", false));
    out.push(this.turnUsage(m));
    if (interrupted) out.push({ type: "turn.canceled", turnId: turn.id });
    else if (m.subtype === "success") out.push({ type: "turn.completed", turnId: turn.id, stopReason: stopReason(str(m.stop_reason)) });
    else {
      const errors = arr(m.errors).filter((e): e is string => typeof e === "string");
      out.push({ type: "turn.failed", turnId: turn.id, message: errors.join("; ") || str(m.subtype) || "error", ...(m.subtype ? { code: str(m.subtype) } : {}) });
    }
    this.turn = null;
    this.blockCount.clear();
    if (!this.running()) out.push({ type: "session.settled" });
    return out;
  }

  private turnUsage(m: Obj): AdapterEvent {
    const u = obj(m.usage);
    const since = obj(m.model_usage_since_last_result ?? m.modelUsage);
    let cost: number | undefined;
    for (const v of Object.values(since)) { const c = num(obj(v).costUSD); if (c !== undefined) cost = (cost ?? 0) + c; }
    const model = this.lastModel ?? Object.keys(since)[0];
    const window = model ? num(obj(obj(m.modelUsage)[model]).contextWindow) : undefined;
    const e: AdapterEvent = { type: "usage", scope: "turn" };
    if (model) e.model = model;
    if (num(u.input_tokens) !== undefined) e.inputTokens = num(u.input_tokens);
    if (num(u.output_tokens) !== undefined) e.outputTokens = num(u.output_tokens);
    if (num(u.cache_read_input_tokens) !== undefined) e.cacheReadTokens = num(u.cache_read_input_tokens);
    if (num(u.cache_creation_input_tokens) !== undefined) e.cacheWriteTokens = num(u.cache_creation_input_tokens);
    if (cost !== undefined) e.costUsd = cost;
    if (window !== undefined) e.contextSize = window;
    return e;
  }

  // ------------------------------------------------------------ helpers

  private ensureTurn(uuid: string | undefined): AdapterEvent[] {
    if (this.turn) return [];
    return this.pending.length ? this.startPending() : this.startAgent(uuid);
  }

  private startPending(): AdapterEvent[] {
    const p = this.pending.shift()!;
    this.turn = { id: `turn-${p.promptId}`, origin: "prompt", promptId: p.promptId, interrupting: false };
    return [
      { type: "turn.started", turnId: this.turn.id, origin: "prompt", promptId: p.promptId },
      upsert({ kind: "user_message", id: `user-${p.promptId}`, text: p.text, promptId: p.promptId }),
    ];
  }

  private startAgent(uuid: string | undefined): AdapterEvent[] {
    this.turn = { id: `turn-agent-${uuid || ++this.agentTurns}`, origin: "agent", interrupting: false };
    return [{ type: "turn.started", turnId: this.turn.id, origin: "agent" }];
  }

  /** Closes the open requests and the open tool calls. With `all`, also the tool calls of a running subagent. */
  private closeOpen(toolStatus: "canceled" | "failed", all: boolean): AdapterEvent[] {
    const out: AdapterEvent[] = [];
    for (const id of this.requests.keys()) out.push({ type: "request.closed", requestId: id, outcome: "canceled" });
    this.requests.clear();
    for (const state of this.tools.values()) {
      if (state.item.status !== "running") continue;
      const owner = state.item.parentItemId ? this.jobs.get(state.item.parentItemId) : undefined;
      if (!all && owner?.status === "running") continue;
      state.item = { ...state.item, status: toolStatus };
      out.push(upsert(state.item));
    }
    return out;
  }

  private running(): boolean {
    for (const job of this.jobs.values()) if (job.status === "running") return true;
    return false;
  }

  private resolvedOf(model: string | undefined): string | undefined {
    return this.config.models.find((m) => m.id === model)?.resolved;
  }

  private configEvent(): AdapterEvent[] {
    const json = JSON.stringify(this.config);
    if (json === this.lastConfig) return [];
    this.lastConfig = json;
    return [{ type: "config.changed", config: structuredClone(this.config) }];
  }
}

// ---------------------------------------------------------------- pure helpers

function upsert(item: Item): AdapterEvent {
  return { type: "item.upsert", item };
}

function obj(v: unknown): Obj {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function questionsOf(input: Obj): Obj[] {
  return arr(input.questions).map(obj);
}

function splitAnswer(v: string | undefined): string[] {
  return v ? v.split(", ") : [];
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return arr(content).map(obj).filter((b) => b.type === "text").map((b) => str(b.text)).join("\n");
}

function stopReason(r: string): "end" | "max_tokens" | "refusal" | "other" {
  return r === "end_turn" ? "end" : r === "max_tokens" ? "max_tokens" : r === "refusal" ? "refusal" : "other";
}

function jobStatus(s: string): Job["status"] {
  if (s === "completed") return "completed";
  if (s === "failed") return "failed";
  if (s === "stopped" || s === "killed" || s === "canceled" || s === "cancelled") return "canceled";
  return "running";
}

function todoStatus(s: string): Todo["status"] {
  return s === "in_progress" ? "in_progress" : s === "completed" ? "completed" : "pending";
}

function requestBody(ctx: ClaudePermissionContext): Omit<AgentRequest, "id" | "toolCallItemId"> {
  if (ctx.toolName === "AskUserQuestion") {
    const qs = questionsOf(ctx.input);
    return {
      kind: "question",
      title: qs.length === 1 ? str(qs[0]!.question) : "Questions",
      questions: qs.map((q, i) => ({
        id: `q${i + 1}`,
        ...(typeof q.header === "string" ? { header: q.header } : {}),
        text: str(q.question),
        options: arr(q.options).map((o) => str(obj(o).label)),
        multiSelect: q.multiSelect === true,
      })),
    };
  }
  if (ctx.toolName === "ExitPlanMode") return { kind: "plan", title: str(ctx.input.plan) || "Approve the plan" }; // [not verified]
  const detail = str(ctx.input.command) || str(ctx.input.file_path) || str(ctx.input.url) || ctx.description || "";
  return { kind: "permission", title: detail ? `${ctx.displayName ?? ctx.toolName}: ${detail}` : ctx.displayName ?? ctx.toolName };
}

/** The detail of a tool call from its input. */
export function toolDetail(name: string, input: Obj): ToolDetail {
  const path = str(input.file_path) || str(input.notebook_path);
  switch (name) {
    case "Bash": return { type: "shell", command: str(input.command) };
    case "Read": return { type: "read", path };
    case "Edit": return { type: "edit", path, diff: stringDiff(path, [{ old: str(input.old_string), new: str(input.new_string) }]) };
    case "MultiEdit":
      return { type: "edit", path, diff: stringDiff(path, arr(input.edits).map(obj).map((e) => ({ old: str(e.old_string), new: str(e.new_string) }))) };
    case "NotebookEdit": return { type: "edit", path };
    case "Write": return { type: "write", path };
    case "Grep": case "Glob": case "WebSearch": return { type: "search", query: str(input.pattern) || str(input.query) };
    case "WebFetch": return { type: "fetch", url: str(input.url) };
    default: {
      const title = str(input.description) || str(input.subject);
      return { type: "other", ...(title ? { title } : {}), input };
    }
  }
}

/** Adds the result of a tool to its detail. */
function finishDetail(detail: ToolDetail, text: string, extra: unknown, isError: boolean): ToolDetail {
  const x = obj(extra);
  switch (detail.type) {
    case "shell": {
      const output = typeof x.stdout === "string" ? [x.stdout, str(x.stderr)].filter(Boolean).join("\n") : text;
      const code = isError ? Number(/^Exit code (\d+)/.exec(text)?.[1] ?? NaN) : 0;
      return { ...detail, output, ...(Number.isInteger(code) ? { exitCode: code } : {}) };
    }
    case "edit": {
      const patch = arr(x.structuredPatch);
      return patch.length ? { ...detail, diff: patchDiff(detail.path, patch) } : detail;
    }
    case "search": {
      const count = num(x.numFiles) ?? num(x.numLines);
      return count !== undefined ? { ...detail, resultCount: count } : detail;
    }
    case "other": return { ...detail, output: text };
    default: return detail;
  }
}

/**
 * A unified diff from the old and new strings of Edit and MultiEdit. The line numbers are not known
 * before the tool runs, thus each hunk starts at line 1. After the tool runs, `structuredPatch` replaces it.
 */
export function stringDiff(path: string, edits: { old: string; new: string }[]): string {
  const hunks = edits.map((e) => {
    const a = e.old === "" ? [] : e.old.split("\n"), b = e.new === "" ? [] : e.new.split("\n");
    return [`@@ -1,${a.length} +1,${b.length} @@`, ...a.map((l) => `-${l}`), ...b.map((l) => `+${l}`)].join("\n");
  });
  return [`--- ${path}`, `+++ ${path}`, ...hunks].join("\n") + "\n";
}

function patchDiff(path: string, patch: unknown[]): string {
  const hunks = patch.map(obj).map((h) =>
    [`@@ -${num(h.oldStart) ?? 1},${num(h.oldLines) ?? 0} +${num(h.newStart) ?? 1},${num(h.newLines) ?? 0} @@`, ...arr(h.lines).map(str)].join("\n"));
  return [`--- ${path}`, `+++ ${path}`, ...hunks].join("\n") + "\n";
}
