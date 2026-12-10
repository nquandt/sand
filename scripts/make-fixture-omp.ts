#!/usr/bin/env bun
/**
 * Make the session fixture of the OMP adapter from a real recording.
 *
 * Input: spikes/omp-interface/recordings/rpc-ui-session.jsonl (spike 0.1, `omp --mode rpc-ui`, two processes).
 * Output: test/fixtures/sessions/omp-rpc-ui.jsonl. Each line is one JSON object:
 *
 *   {"kind":"prompt","promptId":"p1","text":"...","intent":"queue"|"steer"}
 *   {"kind":"interrupt"}
 *   {"kind":"answer","requestId":"...","decision":<RequestDecision>}
 *   {"kind":"restart"}
 *   {"kind":"event","promptId":"p1"|null,"event":<AdapterEvent>}
 *
 * The script gives the recording to `OmpRpcUiConverter` in the recorded order. The driver commands (prompt, steer,
 * abort, extension_ui_response) go to `noteCommand`. The `exited` note goes to `processExited`. The `spawn` note of
 * a new process writes a `restart` line and calls `newProcess`.
 *
 * The script does not merge deltas: the fixture is small without it. Each event goes through the zod schema
 * `AdapterEvent` before the script writes it. An event that is not valid stops the script.
 *
 * Usage: bun scripts/make-fixture-omp.ts [--check]
 * With --check, the script writes nothing. It compares the file on disk with a fresh conversion and stops with 1 if they are different.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { AdapterEvent, RequestDecision } from "../src/contract/session.ts";
import { OmpRpcUiConverter, type OmpUiRequest, type TaggedEvent } from "../src/adapters/omp/convert.ts";

const root = join(import.meta.dir, "..");
export const RECORDING = join(root, "spikes", "omp-interface", "recordings", "rpc-ui-session.jsonl");
export const FIXTURE = join(root, "test", "fixtures", "sessions", "omp-rpc-ui.jsonl");

type FixtureLine =
  | { kind: "prompt"; promptId: string; text: string; intent: "queue" | "steer" }
  | { kind: "interrupt" }
  | { kind: "answer"; requestId: string; decision: RequestDecision }
  | { kind: "restart" }
  | { kind: "event"; promptId: string | null; event: AdapterEvent };

/** Find the decision of the user from the omp reply that the driver sent. */
function decisionFromReply(request: OmpUiRequest | undefined, reply: Record<string, any>): RequestDecision {
  if (reply.cancelled) return { type: "deny" };
  if (typeof reply.confirmed === "boolean") return reply.confirmed ? { type: "allow_once" } : { type: "deny" };
  const value = String(reply.value ?? "");
  const isPermission = /^Allow tool: /.test(request?.title ?? "");
  if (isPermission) {
    if (/for this session/i.test(value)) return { type: "allow_session" };
    if (/^approve/i.test(value)) return { type: "allow_once" };
    return { type: "deny" };
  }
  return { type: "answer", values: [[value]] };
}

/** Convert the recording to fixture lines. The function does no write. */
export function convertRecording(text: string): FixtureLine[] {
  const conv = new OmpRpcUiConverter();
  const out: FixtureLine[] = [];
  let prompts = 0;
  let proc = 1;
  const addEvents = (events: TaggedEvent[]) => {
    for (const t of events) out.push({ kind: "event", promptId: t.promptId, event: AdapterEvent.parse(t.event) });
  };
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    const rec = JSON.parse(raw) as { dir: string; proc: number; msg: Record<string, any> };
    const msg = rec.msg;
    if (rec.dir === "recv") {
      addEvents(conv.pushTagged(msg));
    } else if (rec.dir === "send") {
      if (msg.type === "prompt" || msg.type === "steer") {
        const promptId = `p${++prompts}`;
        const intent = msg.type === "steer" ? "steer" : "queue";
        out.push({ kind: "prompt", promptId, text: String(msg.message), intent });
        addEvents(conv.noteCommandTagged({ type: msg.type, commandId: String(msg.id), promptId, text: String(msg.message) }));
      } else if (msg.type === "abort") {
        out.push({ kind: "interrupt" });
        addEvents(conv.noteCommandTagged({ type: "interrupt", commandId: String(msg.id) }));
      } else if (msg.type === "extension_ui_response") {
        const requestId = String(msg.id);
        const decision = RequestDecision.parse(decisionFromReply(conv.uiRequest(requestId), msg));
        out.push({ kind: "answer", requestId, decision });
        addEvents(conv.noteCommandTagged({ type: "answer", requestId, decision }));
      }
    } else if (rec.dir === "note") {
      if (Array.isArray(msg.spawn) && rec.proc !== proc) {
        proc = rec.proc;
        out.push({ kind: "restart" });
        conv.newProcess();
      } else if (typeof msg.exited === "number") {
        addEvents(conv.processExitedTagged(msg.exited));
      }
    }
  }
  return out;
}

export function fixtureText(lines: FixtureLine[]): string {
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

if (import.meta.main) {
  const fresh = fixtureText(convertRecording(readFileSync(RECORDING, "utf8")));
  if (process.argv.includes("--check")) {
    const same = existsSync(FIXTURE) && readFileSync(FIXTURE, "utf8") === fresh;
    console.log(same ? "The fixture is current." : "The fixture is not current. Run: bun scripts/make-fixture-omp.ts");
    process.exit(same ? 0 : 1);
  }
  mkdirSync(dirname(FIXTURE), { recursive: true });
  writeFileSync(FIXTURE, fresh);
  const counts: Record<string, number> = {};
  for (const line of fresh.trim().split("\n")) {
    const l = JSON.parse(line) as FixtureLine;
    const key = l.kind === "event" ? `event:${l.event.type}` : l.kind;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  console.log(`${FIXTURE}: ${Buffer.byteLength(fresh)} bytes`);
  console.log(counts);
}
