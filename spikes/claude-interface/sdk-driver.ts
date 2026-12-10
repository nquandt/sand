// Spike 0.2: drive Claude Code through @anthropic-ai/claude-agent-sdk (query with streaming input).
// Run in the sandbox: bun sdk-driver.ts <cwd> <recording.jsonl>
// The script starts itself again as a child process for process 1, kills that child
// with SIGKILL, and then resumes the session in process 2.
import { query, type SDKUserMessage, type Query } from "@anthropic-ai/claude-agent-sdk";
import { readFileSync, existsSync } from "node:fs";
import {
  MODEL, PROMPT_1, PROMPT_2, PROMPT_3, PROMPT_4, STEER,
  Recorder, answerQuestions, sleep, until,
} from "./common.ts";

const cwd = process.argv[2] ?? "/workspace/demo-sdk";
const recPath = process.argv[3] ?? "sdk.jsonl";
const phase = process.argv[4] ?? "main";
const CLAUDE = process.env.CLAUDE_BIN ?? "/usr/local/bin/claude";
const idFile = recPath + ".session";

/** An input stream that the driver can push user messages into. */
class Input implements AsyncIterable<SDKUserMessage> {
  queue: SDKUserMessage[] = [];
  wake?: () => void;
  push(m: SDKUserMessage) { this.queue.push(m); this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    while (true) {
      while (this.queue.length) yield this.queue.shift()!;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
}

class SdkSession {
  q!: Query;
  input = new Input();
  sessionId = "";
  results = 0;
  lastOut = Date.now();
  onApproval?: (tool: string) => void;
  onMsg?: (m: any) => void;
  constructor(readonly rec: Recorder, readonly procNo: number) {}

  start(resume?: string) {
    const options = {
      cwd,
      model: MODEL,
      pathToClaudeCodeExecutable: CLAUDE,
      includePartialMessages: true,
      permissionMode: "default" as const,
      settingSources: ["user", "project", "local"] as any,
      resume,
      stderr: (d: string) => this.rec.write("note", { stderr: d }, { proc: this.procNo }),
      canUseTool: async (toolName: string, input: Record<string, unknown>, opts: any) => {
        const { signal, ...rest } = opts;
        this.rec.write("out", { callback: "canUseTool", toolName, input, options: rest }, { proc: this.procNo });
        const updatedInput = toolName === "AskUserQuestion" ? { ...input, answers: answerQuestions(input) } : input;
        const answer = { behavior: "allow" as const, updatedInput, toolUseID: opts.toolUseID };
        this.rec.write("in", { callbackAnswer: "canUseTool", answer }, { proc: this.procNo });
        this.onApproval?.(toolName);
        return answer;
      },
    };
    this.rec.note(`process ${this.procNo} start`, { options: { ...options, canUseTool: "fn", stderr: "fn" } });
    this.q = query({ prompt: this.input, options });
    (async () => {
      for await (const m of this.q) {
        this.lastOut = Date.now();
        this.rec.write("out", m, { proc: this.procNo });
        if ((m as any).session_id && !this.sessionId) this.sessionId = (m as any).session_id;
        if (m.type === "result") this.results++;
        this.onMsg?.(m);
      }
      this.rec.note(`process ${this.procNo} message stream ended`);
    })().catch((e) => this.rec.note("stream error", String(e)));
  }

  prompt(text: string, priority?: "now" | "next" | "later") {
    const m: SDKUserMessage = {
      type: "user", message: { role: "user", content: text },
      parent_tool_use_id: null, ...(priority ? { priority } : {}),
    } as SDKUserMessage;
    this.rec.write("in", m, { proc: this.procNo });
    this.input.push(m);
  }

  async waitTurn(before: number, ms = 300_000, quietMs = 6000) {
    await until(() => this.results > before && Date.now() - this.lastOut > quietMs, ms, "turn end");
  }
}

async function phase1() {
  const rec = new Recorder(recPath, "sdk", true);
  const s = new SdkSession(rec, 1);
  s.start();
  const models = await s.q.supportedModels();
  rec.note("supportedModels", models);

  let steered = false;
  s.onApproval = () => {
    if (steered) return;
    steered = true;
    setTimeout(() => { rec.note("steer", { priority: "next" }); s.prompt(STEER, "next"); }, 500);
  };
  rec.note("turn 1");
  s.prompt(PROMPT_1);
  await s.waitTurn(0, 300_000, 8000);
  s.onApproval = undefined;
  rec.note("turn 1 done", { results: s.results });

  let interrupted = false;
  s.onMsg = (m) => {
    const bash = m.type === "assistant" && m.message.content.some((c: any) => c.type === "tool_use" && c.name === "Bash");
    if (!bash || interrupted) return;
    interrupted = true;
    setTimeout(async () => {
      rec.note("interrupt");
      const before = s.results;
      const r = await s.q.interrupt();
      rec.note("interrupt answered", r ?? null);
      await sleep(8000);
      rec.note("results after interrupt", { count: s.results - before });
    }, 4000);
  };
  rec.note("turn 2");
  const r2 = s.results;
  s.prompt(PROMPT_2);
  await until(() => s.results > r2, 120_000, "turn 2 result");
  await sleep(12_000);
  s.onMsg = undefined;

  const other = models.find((m) => /sonnet/i.test(m.value))?.value ?? models[0]!.value;
  rec.note("setModel", { model: other });
  await s.q.setModel(other);
  rec.note("setModel done");
  rec.note("turn 3");
  const r3 = s.results;
  s.prompt(PROMPT_3);
  await s.waitTurn(r3);
  rec.note("getContextUsage", await s.q.getContextUsage({ detail: "summary" }));
  await Bun.write(idFile, s.sessionId);
  rec.note("process 1 ready to be killed", { sessionId: s.sessionId });
  console.log("READY");
  await sleep(600_000);
}

async function main() {
  const rec = new Recorder(recPath, "sdk");
  rec.note("parent: start process 1 (a child bun process)");
  const child = Bun.spawn(["bun", import.meta.path, cwd, recPath, "phase1"], { stdout: "pipe", stderr: "inherit" });
  const dec = new TextDecoder();
  for await (const c of child.stdout as ReadableStream<Uint8Array>) if (dec.decode(c).includes("READY")) break;
  const sessionId = readFileSync(idFile, "utf8");
  const before = Bun.spawnSync(["pgrep", "-af", "claude"]).stdout.toString();
  rec.note("kill -9 process 1 (bun)", { pid: child.pid, processesBefore: before });
  process.kill(child.pid, "SIGKILL");
  await child.exited;
  await sleep(1000);
  const after = Bun.spawnSync(["pgrep", "-af", "claude"]).stdout.toString();
  rec.note("claude processes after the kill of bun", { processesAfter: after });
  Bun.spawnSync(["pkill", "-9", "-f", "/usr/local/bin/claude"]);

  const rec2 = new Recorder(recPath, "sdk", true);
  const s = new SdkSession(rec2, 2);
  s.start(sessionId);
  rec2.note("turn 4 (after resume)");
  s.prompt(PROMPT_4);
  await s.waitTurn(0);
  rec2.note("getContextUsage", await s.q.getContextUsage({ detail: "summary" }));
  s.q.close();
  rec2.note("end");
  process.exit(0);
}

if (phase === "phase1") await phase1();
else await main();
