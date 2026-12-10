/**
 * Makes the session fixtures of the Claude Code adapter from the recordings of spike 0.2.
 *
 *   bun scripts/make-fixture-claude.ts
 *
 * It reads `spikes/claude-interface/recordings/sdk.jsonl` (Agent SDK) and `cli.jsonl` (stream-json),
 * gives each message to `ClaudeSdkConverter`, and writes `test/fixtures/sessions/claude-sdk.jsonl`
 * and `claude-cli.jsonl`. One JSON object on each line:
 *
 *   {"kind":"prompt","promptId":"p1","text":"...","intent":"queue"|"steer"}
 *   {"kind":"interrupt"}
 *   {"kind":"answer","requestId":"...","decision":<RequestDecision>}
 *   {"kind":"restart"}                       process 2 resumes the session
 *   {"kind":"event","promptId":"p1"|null,"event":<AdapterEvent>}
 *
 * The script keeps each `item.text.delta` event as the converter made it. The fixtures are small
 * (approximately 0.1 MB each), thus the script does not merge deltas. `mergeDeltas()` can merge
 * them if a fixture becomes too large. The zod schema validates each event before the script writes it.
 * The bridge actions (the model list, the model change, the context usage, the kill) are notes or
 * control messages in the recordings. The script gives them to the converter at the same place.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AdapterEvent, RequestDecision } from "../src/contract/session.ts";
import {
  ClaudeSdkConverter, canUseToolResultToDecision, type CanUseToolResult, type ClaudePermissionContext,
} from "../src/adapters/claude/convert.ts";

export type FixtureLine =
  | { kind: "prompt"; promptId: string; text: string; intent: "queue" | "steer" }
  | { kind: "interrupt" }
  | { kind: "answer"; requestId: string; decision: RequestDecision }
  | { kind: "restart" }
  | { kind: "event"; promptId: string | null; event: AdapterEvent };

/** A recorded answer of `canUseTool` and the answer that the converter made from the decision. */
export interface AnswerPair { requestId: string; recorded: CanUseToolResult; produced: CanUseToolResult | null }

export interface Conversion { lines: FixtureLine[]; answers: AnswerPair[] }

type Obj = Record<string, any>;

const ROOT = join(import.meta.dir, "..");
export const RECORDINGS = join(ROOT, "spikes/claude-interface/recordings");
export const FIXTURES = join(ROOT, "test/fixtures/sessions");

/** Converts one recording of spike 0.2 (`iface` `sdk` or `cli`) into fixture lines. */
export function convertRecording(path: string): Conversion {
  const conv = new ClaudeSdkConverter();
  const lines: FixtureLine[] = [];
  const answers: AnswerPair[] = [];
  const asks = new Map<string, ClaudePermissionContext>(); // request ID -> context
  const byToolUse = new Map<string, string>(); // tool use ID -> request ID (SDK)
  const control = new Map<string, { subtype: string; model?: string }>(); // stream-json control requests of the driver
  let prompts = 0;

  const emit = (fn: () => AdapterEvent[]) => {
    const before = conv.promptId;
    const events = fn();
    const promptId = before ?? conv.promptId;
    for (const e of events) lines.push({ kind: "event", promptId, event: AdapterEvent.parse(e) });
  };
  const ask = (ctx: ClaudePermissionContext) => {
    emit(() => {
      const r = conv.canUseTool(ctx);
      asks.set(r.requestId, ctx);
      if (ctx.toolUseID) byToolUse.set(ctx.toolUseID, r.requestId);
      return r.events;
    });
  };
  const answer = (requestId: string | undefined, recorded: CanUseToolResult) => {
    const ctx = requestId ? asks.get(requestId) : undefined;
    if (!requestId || !ctx) throw new Error(`answer with no request: ${requestId}`);
    const decision = RequestDecision.parse(canUseToolResultToDecision(recorded, ctx));
    lines.push({ kind: "answer", requestId, decision });
    emit(() => {
      const r = conv.resolve(requestId, decision);
      answers.push({ requestId, recorded, produced: r.result });
      return r.events;
    });
  };
  const prompt = (m: Obj) => {
    const promptId = `p${++prompts}`;
    const text = typeof m.message?.content === "string" ? m.message.content : JSON.stringify(m.message?.content);
    const steer = m.priority === "next";
    lines.push({ kind: "prompt", promptId, text, intent: steer ? "steer" : "queue" });
    emit(() => (steer ? conv.steer(promptId, text) : conv.promptSent(promptId, text)));
  };
  const restart = (code: number | null, message?: string) => {
    emit(() => conv.processExited(code, message));
    lines.push({ kind: "restart" });
  };

  for (const raw of readFileSync(path, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    const { dir, iface, msg } = JSON.parse(raw) as { dir: string; iface: string; msg: Obj };
    if (dir === "note") {
      const text = String(msg.text ?? "");
      if (text === "supportedModels") emit(() => conv.models(msg.data));
      // stream-json records the interrupt as a control request too; the SDK has only the note.
      else if (text === "interrupt" && iface === "sdk") { lines.push({ kind: "interrupt" }); emit(() => conv.interrupt()); }
      else if (text === "setModel") emit(() => conv.modelSet(msg.data.model));
      else if (text === "getContextUsage") emit(() => conv.contextUsage(msg.data));
      else if (text.startsWith("kill -9 process 1")) restart(null, "SIGKILL");
      else if (text === "process 1 exited") restart(msg.data?.code ?? null);
      continue;
    }
    if (dir === "in") {
      if (msg.type === "user") prompt(msg);
      else if (msg.callbackAnswer === "canUseTool") answer(byToolUse.get(msg.answer.toolUseID), msg.answer);
      else if (msg.type === "control_request") {
        const sub = msg.request?.subtype;
        if (sub === "interrupt") { lines.push({ kind: "interrupt" }); emit(() => conv.interrupt()); }
        else control.set(msg.request_id, { subtype: sub, model: msg.request?.model });
      } else if (msg.type === "control_response" && msg.response?.response?.behavior) {
        answer(msg.response.request_id, msg.response.response);
      }
      continue;
    }
    // dir === "out"
    if (msg.callback === "canUseTool") {
      const o = msg.options ?? {};
      ask({
        toolName: msg.toolName, input: msg.input, suggestions: o.suggestions, toolUseID: o.toolUseID, requestId: o.requestId,
        displayName: o.displayName, description: o.description, blockedPath: o.blockedPath,
      });
    } else if (msg.type === "control_request" && msg.request?.subtype === "can_use_tool") {
      const r = msg.request;
      ask({
        toolName: r.tool_name, input: r.input, suggestions: r.permission_suggestions, toolUseID: r.tool_use_id, requestId: msg.request_id,
        displayName: r.display_name, description: r.description, blockedPath: r.blocked_path,
      });
    } else if (msg.type === "control_response") {
      const res = msg.response ?? {};
      const req = control.get(res.request_id);
      if (Array.isArray(res.response?.models)) emit(() => conv.models(res.response.models));
      if (req?.subtype === "set_model" && req.model) emit(() => conv.modelSet(req.model!));
      if (req?.subtype === "get_context_usage") emit(() => conv.contextUsage(res.response));
    } else emit(() => conv.push(msg));
  }
  return { lines, answers };
}

/** Merges consecutive text deltas of one item. */
export function mergeDeltas(lines: FixtureLine[]): FixtureLine[] {
  const out: FixtureLine[] = [];
  for (const line of lines) {
    const last = out[out.length - 1];
    if (line.kind === "event" && line.event.type === "item.text.delta" && last?.kind === "event"
      && last.event.type === "item.text.delta" && last.event.itemId === line.event.itemId && last.promptId === line.promptId) {
      last.event = { ...last.event, text: last.event.text + line.event.text };
    } else out.push(line.kind === "event" ? { ...line, event: { ...line.event } } : line);
  }
  return out;
}

export function serialize(lines: FixtureLine[]): string {
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

export const FIXTURE_FILES = [
  { recording: "sdk.jsonl", fixture: "claude-sdk.jsonl" },
  { recording: "cli.jsonl", fixture: "claude-cli.jsonl" },
] as const;

if (import.meta.main) {
  mkdirSync(FIXTURES, { recursive: true });
  for (const f of FIXTURE_FILES) {
    const { lines } = convertRecording(join(RECORDINGS, f.recording));
    const text = serialize(lines);
    const out = join(FIXTURES, f.fixture);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
    const counts: Record<string, number> = {};
    for (const l of lines) { const k = l.kind === "event" ? `event:${l.event.type}` : l.kind; counts[k] = (counts[k] ?? 0) + 1; }
    console.log(`${f.fixture}: ${lines.length} lines, ${Buffer.byteLength(text)} bytes`, counts);
  }
}
