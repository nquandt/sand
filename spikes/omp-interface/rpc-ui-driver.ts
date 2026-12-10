// Spike 0.1: drive `omp --mode rpc-ui` through one scripted session and record every frame.
// Run in the sandbox: bun rpc-ui-driver.ts <recording.jsonl> [mode]   (mode: rpc-ui | rpc)
import { mkdirSync, writeFileSync } from "node:fs";
import { JsonlProc, Recorder, log, sleep } from "./lib.ts";

type Json = Record<string, any>;

const out = process.argv[2] ?? "rpc-ui-session.jsonl";
const mode = process.argv[3] ?? "rpc-ui";
const MODEL = "anthropic/claude-haiku-4-5";
const cwd = "/workspace/demo";
const sessionDir = `/state/spike/${mode}-sessions`;
mkdirSync(cwd, { recursive: true });
mkdirSync(sessionDir, { recursive: true });
writeFileSync(`${cwd}/notes.txt`, "hello\nsecond line\n");

const rec = new Recorder(out);
let nextId = 1;

function argv(extra: string[] = []) {
  return [
    "omp", "--mode", mode, "--model", MODEL, "--smol", MODEL, "--slow", MODEL,
    "--approval-mode", "always-ask", "--session-dir", sessionDir, "--no-title", ...extra,
  ];
}

/** Answer approvals and questions the way a person in the UI would. */
function attachUiAnswers(p: JsonlProc) {
  p.onMessage((m) => {
    if (m.type !== "extension_ui_request") return;
    const opts: string[] = m.options ?? [];
    switch (m.method) {
      case "select": {
        const approve = opts.find((o) => o === "Approve") ?? opts.find((o) => /^approve/i.test(o));
        const blue = opts.find((o) => /blue/i.test(o));
        const pick = approve ?? blue ?? opts.find((o) => !/done|other/i.test(o)) ?? opts[0];
        log("ui select", JSON.stringify(m.title).slice(0, 80), "->", pick);
        p.send({ type: "extension_ui_response", id: m.id, value: pick });
        break;
      }
      case "confirm":
        p.send({ type: "extension_ui_response", id: m.id, confirmed: true });
        break;
      case "input":
      case "editor":
        p.send({ type: "extension_ui_response", id: m.id, value: "blue" });
        break;
      case "ask":
        p.send({
          type: "extension_ui_response",
          id: m.id,
          answers: (m.questions ?? []).map((q: Json) => ({
            id: q.id,
            selectedOptions: [q.options?.find((o: Json) => /blue/i.test(o.label))?.label ?? q.options?.[0]?.label],
          })),
        });
        break;
      default:
        break; // notify, setStatus, setWidget, cancel: no answer
    }
  });
}

async function command(p: JsonlProc, cmd: Json, timeoutMs = 60_000): Promise<Json> {
  const id = `c${nextId++}`;
  const wait = p.waitFor((m) => m.type === "response" && m.id === id, timeoutMs, `response ${cmd.type}`);
  p.send({ id, ...cmd });
  return wait;
}

async function prompt(p: JsonlProc, message: string, during?: (id: string) => Promise<void>, timeoutMs = 240_000) {
  const id = `c${nextId++}`;
  const done = p.waitFor((m) => m.type === "prompt_result" && m.id === id, timeoutMs, `prompt_result ${id}`);
  rec.write("note", p.n, { step: "prompt", id, message });
  p.send({ id, type: "prompt", message });
  if (during) await during(id);
  const r = await done;
  log("prompt_result", id, r.status);
  await sleep(1500);
  return r;
}

async function main() {
  // ---------- process 1 ----------
  const p1 = new JsonlProc(1, argv(), cwd, rec);
  attachUiAnswers(p1);
  await p1.waitFor((m) => m.type === "ready", 60_000, "ready", true);
  await command(p1, { type: "set_subagent_subscription", level: "events" });
  await command(p1, { type: "get_state" });
  const models = await command(p1, { type: "get_available_models" }, 120_000);
  rec.write("note", 1, { modelCount: models.data?.models?.length ?? models.data?.length });
  await command(p1, { type: "set_model", provider: "anthropic", modelId: "claude-haiku-4-5" });
  await command(p1, { type: "get_available_thinking_levels" });
  await command(p1, { type: "set_thinking_level", level: "low" });

  rec.write("note", 1, { step: "turn 1: todo, shell, edit, question" });
  await prompt(
    p1,
    "Do these steps in order. 1) Use the todo tool to make a to-do list with three items: run ls, edit notes.txt, ask the user a question. " +
      "2) Run `ls -la` with the bash tool. 3) Edit notes.txt: change the first line 'hello' to 'hello world'. " +
      "4) Use the ask tool to ask me one question: which color do I prefer, with the options red and blue. " +
      "Mark each to-do item completed when it is done. 5) End with one short sentence.",
  );
  await command(p1, { type: "get_session_stats" });

  rec.write("note", 1, { step: "turn 2: subagent" });
  await prompt(
    p1,
    "Use the task tool to start exactly one subagent. Its job: read notes.txt and report the first line. Then tell me what it reported, in one sentence.",
    undefined,
    360_000,
  );
  await command(p1, { type: "get_subagents" });

  rec.write("note", 1, { step: "turn 3: steer" });
  await prompt(p1, "Run the shell command `sleep 8; echo first` with the bash tool, then reply with one short sentence.", async () => {
    await p1.waitFor((m) => m.type === "tool_execution_start", 120_000, "tool start");
    await sleep(1000);
    const r = await command(p1, { type: "steer", message: "Also include the word BANANA in your final reply." });
    log("steer", r.success);
  });

  rec.write("note", 1, { step: "turn 4: interrupt" });
  const ends: string[] = [];
  const count = (m: Json) => {
    if (["agent_end", "prompt_result", "turn_end", "session_settled"].includes(m.type)) ends.push(`${m.type}${m.isTerminal === false ? "(nonterminal)" : ""}${m.status ? `:${m.status}` : ""}`);
  };
  p1.onMessage(count);
  await prompt(p1, "Run the shell command `sleep 60; echo late` with the bash tool. After it ends, say DONE.", async () => {
    await p1.waitFor((m) => m.type === "tool_execution_start", 120_000, "tool start");
    await sleep(3000);
    ends.length = 0;
    const r = await command(p1, { type: "abort" });
    log("abort", r.success);
  });
  await sleep(6000);
  rec.write("note", 1, { endEventsAfterAbort: ends });
  log("ends after abort", ends);

  const stats = await command(p1, { type: "get_session_stats" });
  const state = await command(p1, { type: "get_state" });
  const sessionFile: string = state.data?.sessionFile;
  rec.write("note", 1, { sessionFile, sessionId: state.data?.sessionId, stats: stats.data });

  // ---------- restart ----------
  p1.kill("SIGKILL");
  await p1.exited;
  await sleep(1000);

  const p2 = new JsonlProc(2, argv(["--resume", sessionFile]), cwd, rec);
  attachUiAnswers(p2);
  await p2.waitFor((m) => m.type === "ready", 60_000, "ready", true);
  const state2 = await command(p2, { type: "get_state" });
  rec.write("note", 2, { sameSession: state2.data?.sessionId === state.data?.sessionId });
  const msgs = await command(p2, { type: "get_messages" }, 60_000);
  rec.write("note", 2, { restoredMessages: msgs.data?.messages?.length });
  await prompt(p2, "Which color did I choose when you asked me? Answer in one word.");
  await command(p2, { type: "get_session_stats" });
  p2.proc.stdin && (p2.proc.stdin as any).end();
  await Promise.race([p2.exited, sleep(10_000)]);
  p2.kill("SIGTERM");
  log("done");
  process.exit(0);
}

main().catch((e) => {
  log("FAILED", e);
  rec.write("note", 0, { failed: String(e) });
  process.exit(1);
});
