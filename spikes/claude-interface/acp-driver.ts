// Spike 0.2: drive Claude Code through the ACP adapter @agentclientprotocol/claude-agent-acp (ACP v1).
// A raw JSON-RPC client over stdio, so that the recording has the exact frames.
// Run in the sandbox: bun acp-driver.ts <cwd> <recording.jsonl>
// ACP_RUNTIME=node|bun selects the runtime of the adapter (default bun).
import {
  MODEL, PROMPT_1, PROMPT_2, PROMPT_3, PROMPT_4, STEER,
  Recorder, sleep, until,
} from "./common.ts";

const cwd = process.argv[2] ?? "/workspace/demo-acp";
const rec = new Recorder(process.argv[3] ?? "acp.jsonl", "acp");
const ADAPTER = `${import.meta.dir}/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`;
const RUNTIME = process.env.ACP_RUNTIME ?? "bun";

class AcpClient {
  proc!: ReturnType<typeof Bun.spawn>;
  nextId = 1;
  pending = new Map<number, (m: any) => void>();
  lastOut = Date.now();
  sessionId = "";
  onRequest?: (m: any) => void;
  onUpdate?: (u: any) => void;
  constructor(readonly procNo: number) {}

  start() {
    const argv = [RUNTIME, ADAPTER];
    rec.note(`process ${this.procNo} start`, { argv });
    this.proc = Bun.spawn(argv, {
      cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_BIN ?? "/usr/local/bin/claude" },
    });
    this.lines(this.proc.stdout as any, (l) => this.onLine(l));
    this.lines(this.proc.stderr as any, (l) => rec.write("note", { stderr: l }, { proc: this.procNo }));
    this.proc.exited.then((code) => rec.note(`process ${this.procNo} exited`, { code }));
  }

  async lines(stream: ReadableStream<Uint8Array>, fn: (l: string) => void) {
    const dec = new TextDecoder();
    let buf = "";
    for await (const c of stream) {
      buf += dec.decode(c, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        if (l.trim()) fn(l);
      }
    }
  }

  write(obj: any) {
    rec.write("in", obj, { proc: this.procNo });
    (this.proc.stdin as any).write(JSON.stringify(obj) + "\n");
    (this.proc.stdin as any).flush?.();
  }
  call(method: string, params: any): Promise<any> {
    const id = this.nextId++;
    const p = new Promise((r) => this.pending.set(id, r));
    this.write({ jsonrpc: "2.0", id, method, params });
    return p;
  }
  notify(method: string, params: any) { this.write({ jsonrpc: "2.0", method, params }); }
  reply(id: any, result: any) { this.write({ jsonrpc: "2.0", id, result }); }

  onLine(l: string) {
    this.lastOut = Date.now();
    let m: any;
    try { m = JSON.parse(l); } catch { rec.write("out", { raw: l }, { proc: this.procNo }); return; }
    rec.write("out", m, { proc: this.procNo });
    if (m.id !== undefined && !m.method) { this.pending.get(m.id)?.(m); this.pending.delete(m.id); return; }
    if (m.method === "session/update") { this.onUpdate?.(m.params.update); return; }
    if (m.method === "session/request_permission") {
      const opt = m.params.options.find((o: any) => o.kind === "allow_once") ?? m.params.options[0];
      this.reply(m.id, { outcome: { outcome: "selected", optionId: opt.optionId } });
      this.onRequest?.(m);
      return;
    }
    if (m.method === "elicitation/create") {
      const props = m.params.requestedSchema?.properties ?? m.params.schema?.properties ?? {};
      const content: Record<string, unknown> = {};
      for (const [k, v] of Object.entries<any>(props)) {
        if (k.endsWith("_custom")) continue;
        const choices = (v.oneOf ?? v.enum ?? []).map((o: any) => o.const ?? o);
        content[k] = choices.find((c: string) => /blue/i.test(c)) ?? choices[0];
      }
      this.reply(m.id, { action: "accept", content });
      this.onRequest?.(m);
      return;
    }
    if (m.id !== undefined && m.method) {
      rec.note("unhandled agent request", { method: m.method });
      this.write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by the spike" } });
    }
  }

  async init() {
    return this.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
        subagents: {}, // the subagents RFD form: subagent_update and session_message

      },
      clientInfo: { name: "sand-spike", version: "0.0.0" },
    });
  }
}

function text(t: string) { return [{ type: "text", text: t }]; }

// ---- process 1
const c1 = new AcpClient(1);
c1.start();
rec.note("initialize answered", (await c1.init()).result?.agentCapabilities ?? null);
const created = await c1.call("session/new", { cwd, mcpServers: [] });
c1.sessionId = created.result.sessionId;
const cfg = created.result.configOptions ?? [];
rec.note("session/new answered", { modes: created.result.modes, models: created.result.models, configIds: cfg.map((o: any) => o.id) });
const modelOpt = cfg.find((o: any) => o.id === "model" || o.category === "model");
const modelValues = (modelOpt?.options ?? []).map((o: any) => o.value);
const haiku = modelValues.find((v: string) => v === MODEL) ?? modelValues.find((v: string) => /haiku/i.test(v));
if (modelOpt && haiku) rec.note("set model haiku", await c1.call("session/set_config_option",
  { sessionId: c1.sessionId, configId: modelOpt.id, value: haiku }));
const modeOpt = cfg.find((o: any) => o.id === "mode" || o.category === "mode");
if (modeOpt) rec.note("set mode default", await c1.call("session/set_config_option",
  { sessionId: c1.sessionId, configId: modeOpt.id, value: "default" }));

let steered = false;
c1.onRequest = (m) => {
  if (steered || m.method !== "session/request_permission") return;
  steered = true;
  setTimeout(async () => {
    rec.note("steer");
    rec.note("steer answered", await c1.call("_session/steering", { sessionId: c1.sessionId, prompt: text(STEER) }));
  }, 500);
};
rec.note("turn 1");
const t1 = await c1.call("session/prompt", { sessionId: c1.sessionId, prompt: text(PROMPT_1) });
rec.note("turn 1 done", t1.result ?? t1.error);
c1.onRequest = undefined;
await sleep(5000);

let interrupted = false;
let endCount = 0;
c1.onUpdate = (u) => {
  // The first tool_call has an empty rawInput. The command comes in a tool_call_update.
  if (interrupted || !String(u.sessionUpdate).startsWith("tool_call") || !/sleep 20/.test(JSON.stringify(u.rawInput ?? {}))) return;
  interrupted = true;
  setTimeout(() => { rec.note("interrupt (session/cancel)"); c1.notify("session/cancel", { sessionId: c1.sessionId }); }, 4000);
};
rec.note("turn 2");
const t2 = await c1.call("session/prompt", { sessionId: c1.sessionId, prompt: text(PROMPT_2) });
endCount++;
rec.note("turn 2 done", t2.result ?? t2.error);
await sleep(10_000);
rec.note("end events of turn 2", { count: endCount });
c1.onUpdate = undefined;

const sonnet = modelValues.find((v: string) => /sonnet/i.test(v));
if (modelOpt && sonnet) rec.note("set model sonnet", await c1.call("session/set_config_option",
  { sessionId: c1.sessionId, configId: modelOpt.id, value: sonnet }));
rec.note("turn 3");
rec.note("turn 3 done", (await c1.call("session/prompt", { sessionId: c1.sessionId, prompt: text(PROMPT_3) })).result);
await sleep(3000);
rec.note("kill process 1", { sessionId: c1.sessionId });
c1.proc.kill(9);
await c1.proc.exited;
await sleep(1000);
rec.note("claude processes after the kill", { ps: Bun.spawnSync(["pgrep", "-af", "claude"]).stdout.toString() });
Bun.spawnSync(["pkill", "-9", "-f", "/usr/local/bin/claude"]);

// ---- process 2: session/load
const c2 = new AcpClient(2);
c2.start();
await c2.init();
c2.sessionId = c1.sessionId;
const loaded = await c2.call("session/load", { sessionId: c1.sessionId, cwd, mcpServers: [] });
rec.note("session/load answered", { ok: !!loaded.result, error: loaded.error ?? null });
const cfg2 = loaded.result?.configOptions ?? [];
const m2 = cfg2.find((o: any) => o.id === "model" || o.category === "model");
if (m2 && haiku) await c2.call("session/set_config_option", { sessionId: c2.sessionId, configId: m2.id, value: haiku });
rec.note("turn 4 (after load)");
rec.note("turn 4 done", (await c2.call("session/prompt", { sessionId: c2.sessionId, prompt: text(PROMPT_4) })).result);
await sleep(3000);
c2.proc.kill();
rec.note("end");
process.exit(0);
