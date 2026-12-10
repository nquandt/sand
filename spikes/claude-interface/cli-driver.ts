// Spike 0.2: drive `claude -p` with stream-json input and output.
// Run in the sandbox: bun cli-driver.ts <cwd> <recording.jsonl>
import {
  MODEL, PROMPT_1, PROMPT_2, PROMPT_3, PROMPT_4, STEER,
  Recorder, answerQuestions, sleep, until,
} from "./common.ts";

const cwd = process.argv[2] ?? "/workspace/demo-cli";
const rec = new Recorder(process.argv[3] ?? "cli.jsonl", "cli");
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const STEER_PRIORITY = (process.env.STEER_PRIORITY ?? "next") as "now" | "next" | "later";

class CliSession {
  proc!: ReturnType<typeof Bun.spawn>;
  sessionId = "";
  results = 0;
  lastOut = Date.now();
  approvals = 0;
  onApproval?: (req: any) => void;
  onMsg?: (msg: any) => void;
  pending = new Map<string, (r: any) => void>();
  nextId = 1;

  constructor(readonly procNo: number) {}

  start(extra: string[]) {
    const argv = [
      CLAUDE, "-p",
      "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool", "stdio",
      "--permission-mode", "default",
      "--model", MODEL,
      ...extra,
    ];
    rec.note(`process ${this.procNo} start`, { argv: argv.slice(1) });
    this.proc = Bun.spawn(argv, { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.readLines(this.proc.stdout as ReadableStream<Uint8Array>, (l) => this.onLine(l));
    this.readLines(this.proc.stderr as ReadableStream<Uint8Array>, (l) =>
      rec.write("note", { stderr: l }, { proc: this.procNo }));
    this.proc.exited.then((code) => rec.note(`process ${this.procNo} exited`, { code }));
  }

  async readLines(stream: ReadableStream<Uint8Array>, fn: (l: string) => void) {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) fn(line);
      }
    }
  }

  send(obj: any) {
    rec.write("in", obj, { proc: this.procNo });
    (this.proc.stdin as any).write(JSON.stringify(obj) + "\n");
    (this.proc.stdin as any).flush?.();
  }

  request(request: any): Promise<any> {
    const request_id = `drv-${this.procNo}-${this.nextId++}`;
    const p = new Promise((res) => this.pending.set(request_id, res));
    this.send({ type: "control_request", request_id, request });
    return p;
  }

  prompt(text: string, priority?: "now" | "next" | "later") {
    this.send({
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      session_id: this.sessionId,
      ...(priority ? { priority } : {}),
    });
  }

  onLine(line: string) {
    this.lastOut = Date.now();
    let msg: any;
    try { msg = JSON.parse(line); } catch { rec.write("out", { raw: line }, { proc: this.procNo }); return; }
    rec.write("out", msg, { proc: this.procNo });
    if (msg.session_id && !this.sessionId) this.sessionId = msg.session_id;
    if (msg.type === "result") this.results++;
    this.onMsg?.(msg);
    if (msg.type === "control_response") {
      const id = msg.response?.request_id;
      this.pending.get(id)?.(msg.response);
      this.pending.delete(id);
    }
    if (msg.type === "control_request" && msg.request?.subtype === "can_use_tool") {
      this.approvals++;
      const r = msg.request;
      const updatedInput = r.tool_name === "AskUserQuestion"
        ? { ...r.input, answers: answerQuestions(r.input) }
        : r.input;
      this.send({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id,
          response: { behavior: "allow", updatedInput, toolUseID: r.tool_use_id } },
      });
      this.onApproval?.(msg);
    }
  }

  /** A turn is at its end when a result came and no output came for quietMs. */
  async waitTurn(resultsBefore: number, ms = 240_000, quietMs = 6000) {
    await until(() => this.results > resultsBefore && Date.now() - this.lastOut > quietMs, ms, "turn end");
  }
}

// ---- process 1: prompt, tools, approval, question, subagent, steer, interrupt, model
const s1 = new CliSession(1);
s1.start([]);
const init = await s1.request({ subtype: "initialize" });
rec.note("models from initialize", (init.response?.models ?? []).map((m: any) => m.value));

let steered = false;
s1.onApproval = () => {
  if (steered) return;
  steered = true;
  setTimeout(() => { rec.note("steer", { priority: STEER_PRIORITY }); s1.prompt(STEER, STEER_PRIORITY); }, 500);
};
rec.note("turn 1");
s1.prompt(PROMPT_1);
await s1.waitTurn(0, 300_000, 8000);
rec.note("turn 1 done", { results: s1.results, approvals: s1.approvals });

s1.onApproval = undefined;
let interrupted = false;
s1.onMsg = (m) => {
  const bash = m.type === "assistant" && m.message.content.some((c: any) => c.type === "tool_use" && c.name === "Bash");
  if (!bash || interrupted) return;
  interrupted = true;
  setTimeout(async () => {
    rec.note("interrupt");
    const before = s1.results;
    const r = await s1.request({ subtype: "interrupt" });
    rec.note("interrupt answered", r);
    await sleep(8000);
    rec.note("results after interrupt", { count: s1.results - before });
  }, 4000);
};
rec.note("turn 2");
const r2 = s1.results;
s1.prompt(PROMPT_2);
await until(() => s1.results > r2, 120_000, "turn 2 result");
await sleep(12_000);
s1.onMsg = undefined;

const models = (init.response?.models ?? []).map((m: any) => m.value);
const other = models.find((m: string) => /sonnet/i.test(m)) ?? models[0];
rec.note("set_model", { model: other });
rec.note("set_model answered", await s1.request({ subtype: "set_model", model: other }));
rec.note("turn 3");
const r3 = s1.results;
s1.prompt(PROMPT_3);
await s1.waitTurn(r3);
rec.note("context usage", await s1.request({ subtype: "get_context_usage" }));

rec.note("kill process 1", { sessionId: s1.sessionId });
s1.proc.kill(9);
await s1.proc.exited;

// ---- process 2: resume
const s2 = new CliSession(2);
s2.sessionId = s1.sessionId;
s2.start(["--resume", s1.sessionId]);
await s2.request({ subtype: "initialize" });
rec.note("turn 4 (after resume)");
s2.prompt(PROMPT_4);
await s2.waitTurn(0);
rec.note("context usage", await s2.request({ subtype: "get_context_usage" }));
(s2.proc.stdin as any).end();
await s2.proc.exited;
rec.note("end");
process.exit(0);
