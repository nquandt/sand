/**
 * `sand chat <sandbox>`: the terminal client of the chat session of a sandbox (docs/ui-plan.md, phase 3c, step 4).
 * Preview.
 *
 * The client and the web chat are clients of the same session: the same snapshot, the same stream, and the
 * same commands. The client does not read the harness name. A different harness behind the bridge gives the
 * same client.
 *
 * A line of text goes to the agent as a prompt. The commands of the client start with "/". "//" sends a text
 * that starts with "/" to the agent, for example "//compact".
 */
import type { SandApi } from "@sand/client-core/api.ts";
import type { AgentRequest, Item, QueuedPrompt, RequestDecision, SessionSnapshot, StreamEvent } from "@sand/client-core/types.ts";
import { SandError } from "../contract/types.ts";
import { interruptAction } from "./line-editor.ts";
import { promptLabel } from "@sand/client-core/queue.ts";

/** The calls of the session API that the client uses. A test can give a fake. */
export type ChatApi = Pick<SandApi, "getSession" | "subscribe" | "sendPrompt" | "cancelPrompt" | "answerRequest" | "interrupt" | "startBridge">;

export interface ChatIo {
  /** Write text with no line end added. */
  write(text: string): void;
  /** The lines that the person types. The end of the lines stops the client. */
  lines: AsyncIterable<string>;
  /**
   * Set by a terminal that reads keys (the line editor). `onInterrupt` gets each Ctrl+C. `close` ends `lines`.
   * With these the client shows the hints of an interactive client.
   */
  onInterrupt?(handler: () => void): void;
  close?(): void;
}

export const CHAT_HELP = [
  "Type a line to send it to the agent. The agent does the prompts in sequence.",
  "  /steer <text>     send the text to the agent now, in the current turn",
  "  /interrupt        stop the current turn",
  "  /queue            show the prompts that wait or run",
  "  /cancel <id>      remove a prompt that waits",
  "  /allow            allow the open request one time",
  "  /always           allow the open request for the session",
  "  /deny [text]      deny the open request",
  "  /answer <values>  answer the open question: an option number or a text; \"|\" between questions, \",\" between values",
  "  /start            start the agent in the sandbox again",
  "  //<text>          send a text that starts with \"/\" to the agent",
  "  /help             show this help",
  "  /quit             stop the client (the agent continues)",
];

/** Run the client until the person types /quit or the input stops. Returns the exit code. */
export async function chatClient(api: ChatApi, sessionId: string, io: ChatIo): Promise<number> {
  const view = new ChatView(io.write);
  view.hintOnIdle = io.onInterrupt !== undefined;
  let snapshot = await api.getSession(sessionId);
  if (!snapshot) throw new SandError("not_found", `no session "${sessionId}"`);
  view.open(snapshot);

  let unsubscribe = () => {};
  const subscribe = (after: number) => {
    unsubscribe = api.subscribe(sessionId, after, (event) => {
      if (event.type === "resync") void resync();
      else view.event(event);
    });
  };
  const resync = async () => {
    unsubscribe();
    const next = await api.getSession(sessionId);
    if (!next) return view.line("The session went away.");
    view.catchUp(next);
    subscribe(next.lastSeq);
  };
  subscribe(snapshot.lastSeq);

  let lastInterruptAt: number | null = null;
  io.onInterrupt?.(() => {
    const now = Date.now();
    if (interruptAction(view.running, lastInterruptAt, now) === "exit") return io.close?.();
    lastInterruptAt = now;
    view.line("Interrupting the turn. Press Ctrl+C again to exit.");
    api.interrupt(sessionId).catch((error) => view.line(`error: ${error instanceof Error ? error.message : String(error)}`));
  });

  try {
    for await (const raw of io.lines) {
      const line = raw.trim();
      if (!line) continue;
      try {
        if (await command(api, sessionId, view, line) === "quit") break;
      } catch (error) {
        view.line(`error: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    unsubscribe();
  }
  return 0;
}

async function command(api: ChatApi, id: string, view: ChatView, line: string): Promise<"quit" | void> {
  if (line.startsWith("//")) return api.sendPrompt(id, line.slice(1), "queue");
  if (!line.startsWith("/")) return api.sendPrompt(id, line, "queue");
  const space = line.indexOf(" ");
  const name = (space < 0 ? line : line.slice(0, space)).slice(1);
  const rest = space < 0 ? "" : line.slice(space + 1).trim();
  switch (name) {
    case "quit":
    case "exit":
      return "quit";
    case "help":
      for (const help of CHAT_HELP) view.line(help);
      return;
    case "steer":
      if (!rest) throw new Error("/steer needs a text");
      return api.sendPrompt(id, rest, "steer");
    case "interrupt":
      return api.interrupt(id);
    case "queue":
      return view.showQueue();
    case "cancel":
      if (!rest) throw new Error("/cancel needs the ID of a prompt (see /queue)");
      return api.cancelPrompt(id, rest);
    case "start": {
      const bridge = await api.startBridge(id);
      return view.line(bridge.state === "failed" ? `The agent did not start: ${bridge.message ?? "no reason"}` : `The agent ${bridge.state}.`);
    }
    case "allow":
    case "always":
    case "deny":
    case "answer": {
      const request = view.openRequest();
      if (!request) throw new Error("no request is open");
      return api.answerRequest(id, request.id, decision(name, rest, request));
    }
    default:
      throw new Error(`no command "/${name}". Type /help. To send the text to the agent, type "//${line.slice(1)}"`);
  }
}

/** The decision of a request command. Exported for the tests. */
export function decision(name: string, rest: string, request: AgentRequest): RequestDecision {
  if (name === "allow") return { type: "allow_once" };
  if (name === "always") return { type: "allow_session" };
  if (name === "deny") return rest ? { type: "deny", message: rest } : { type: "deny" };
  if (!rest) throw new Error("/answer needs a value");
  const questions = request.questions ?? [{ id: "", text: request.title, options: request.options ?? [], multiSelect: false }];
  const parts = rest.split("|").map((part) => part.trim());
  return {
    type: "answer",
    values: questions.map((question, index) => {
      const part = parts[index] ?? "";
      const values = question.multiSelect ? part.split(",").map((value) => value.trim()).filter(Boolean) : [part].filter(Boolean);
      return values.map((value) => {
        const number = Number(value);
        return Number.isInteger(number) && number >= 1 && number <= question.options.length ? question.options[number - 1]! : value;
      });
    }),
  };
}

/** The text output of the client. It keeps what it showed, thus a change shows one time. */
export class ChatView {
  /** The text that the view showed for each item. */
  private readonly shown = new Map<string, string>();
  /** The draft text that the view wrote for each item, with no line end yet. */
  private draft: { itemId: string; text: string } | null = null;
  private readonly requests = new Map<string, AgentRequest>();
  private queue: QueuedPrompt[] = [];
  private status = "";
  /** Show a hint line the first time that the agent is idle. Only for a person at a terminal. */
  hintOnIdle = false;
  private hinted = false;

  /** A turn runs. */
  get running(): boolean {
    return this.status.startsWith("running");
  }

  constructor(private readonly write: (text: string) => void) {}

  line(text: string): void {
    this.endDraft();
    this.write(`${text}\n`);
  }

  open(snapshot: SessionSnapshot): void {
    const s = snapshot.session;
    this.line(`${s.title}  (${s.id})  ${s.harnessLabel} on ${s.backend.label}`);
    this.catchUp(snapshot);
    this.line("Type /help for the commands.");
  }

  /** Show the items, the requests, and the status of a snapshot that the view did not show yet. */
  catchUp(snapshot: SessionSnapshot): void {
    for (const item of snapshot.items) this.item(item);
    this.queue = snapshot.queue;
    for (const request of snapshot.requests) this.request(request);
    this.setStatus(snapshot.session.status, snapshot.session.attention);
  }

  event(event: Exclude<StreamEvent, { type: "resync" }>): void {
    switch (event.type) {
      case "item.upsert":
        return this.item(event.item);
      case "draft":
        return this.draftText(event.itemId, event.text);
      case "request.opened":
        return this.request(event.request);
      case "request.closed":
        if (this.requests.delete(event.requestId)) this.line(`(request ${event.outcome})`);
        return;
      case "queue.changed":
        this.queue = event.queue;
        return;
      case "turn.completed":
        this.queue = event.queue;
        return;
      case "session.changed":
      case "status":
        return this.setStatus(event.status, event.attention);
      case "usage":
      case "saved":
        return;
    }
  }

  openRequest(): AgentRequest | undefined {
    return this.requests.values().next().value;
  }

  showQueue(): void {
    if (this.queue.length === 0) return this.line("No prompt waits.");
    for (const prompt of this.queue) this.line(`${prompt.id}  ${promptLabel(prompt)}  ${prompt.intent}  ${clip(oneLine(prompt.text), 80)}`);
  }

  private item(item: Item): void {
    const text = itemText(item);
    if (this.shown.get(item.id) === text) return;
    const before = this.shown.get(item.id);
    this.shown.set(item.id, text);
    if (this.draft?.itemId === item.id && (item.kind === "assistant_message" || item.kind === "reasoning")) {
      // The draft wrote the start of the text already. Write the remainder.
      const written = this.draft.text;
      this.draft = null;
      this.write(item.text.startsWith(written) ? `${item.text.slice(written.length)}\n` : `\n${text}\n`);
      return;
    }
    // A tool call that changes from "running" shows one short line, not the full block again.
    if (before !== undefined && item.kind === "tool_call") return this.line(`[${item.name}] ${item.status}${item.error ? ` - ${clip(oneLine(item.error), 100)}` : ""}`);
    this.line(text);
  }

  private draftText(itemId: string, text: string): void {
    if (this.shown.has(itemId)) return;
    if (this.draft?.itemId === itemId && text.startsWith(this.draft.text)) {
      this.write(text.slice(this.draft.text.length));
      this.draft.text = text;
      return;
    }
    this.endDraft();
    this.draft = { itemId, text };
    this.write(text);
  }

  private endDraft(): void {
    if (!this.draft) return;
    this.draft = null;
    this.write("\n");
  }

  private request(request: AgentRequest): void {
    if (this.requests.has(request.id)) return;
    this.requests.set(request.id, request);
    this.line(`? ${request.title}${request.preview ? `: ${clip(oneLine(request.preview), 100)}` : ""}`);
    const questions = request.questions ?? (request.options?.length ? [{ id: "", text: "", options: request.options, multiSelect: false }] : []);
    for (const question of questions) {
      if (question.text) this.line(`  ${question.text}${question.multiSelect ? " (one or more)" : ""}`);
      question.options.forEach((option, index) => this.line(`    ${index + 1}. ${option}`));
    }
    this.line(request.kind === "permission" || request.kind === "plan" ? "  /allow, /always, or /deny [text]" : "  /answer <values>, or /deny");
  }

  private setStatus(status: string, attention: string): void {
    const text = attention === "none" ? status : `${status} (${attention})`;
    if (text === this.status) return;
    this.status = text;
    this.line(`-- ${text}`);
    if (this.hintOnIdle && !this.hinted && status === "idle") {
      this.hinted = true;
      this.line("Type a prompt and press Enter. /help shows the commands.");
    }
  }
}

/** The text of one item. */
export function itemText(item: Item): string {
  switch (item.kind) {
    case "user_message":
      return item.text.split("\n").map((line) => `> ${line}`).join("\n");
    case "assistant_message":
      return item.text;
    case "reasoning":
      return `(reasoning) ${clip(oneLine(item.text), 100)}`;
    case "tool_call": {
      const summary = toolSummary(item);
      return `[${item.name}] ${item.status}${summary ? `: ${summary}` : ""}${item.error ? ` - ${clip(oneLine(item.error), 100)}` : ""}`;
    }
    case "todo":
      return item.entries.map((entry) => `${entry.status === "completed" ? "[x]" : entry.status === "in_progress" ? "[>]" : "[ ]"} ${entry.text}`).join("\n");
    case "subagent":
      return `(subagent ${item.agent ?? ""}) ${item.title ?? ""} - ${item.status}`.replace(/\s+/g, " ");
    case "background_job":
      return `(background) ${item.label} - ${item.status}`;
    case "compaction":
      return `(compaction ${item.status})`;
    case "notice":
      return `-- ${item.text}`;
  }
}

function toolSummary(item: Extract<Item, { kind: "tool_call" }>): string {
  const detail = item.detail;
  switch (detail.type) {
    case "shell": return clip(oneLine(detail.command), 100);
    case "read": case "edit": case "write": return detail.path;
    case "search": return clip(oneLine(detail.query), 100);
    case "fetch": return detail.url;
    case "other": return detail.title ? clip(oneLine(detail.title), 100) : "";
  }
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
