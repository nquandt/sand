// Spike 0.1: drive `omp acp` (Agent Client Protocol, JSON-RPC 2.0 over stdio) through one
// scripted session and record every message.
// Run in the sandbox: bun acp-driver.ts <recording.jsonl>
import { mkdirSync, writeFileSync } from "node:fs";
import { JsonlProc, Recorder, log, sleep } from "./lib.ts";

type Json = Record<string, any>;

const out = process.argv[2] ?? "acp-session.jsonl";
const MODEL = "anthropic/claude-haiku-4-5";
const cwd = "/workspace/demo-acp";
mkdirSync(cwd, { recursive: true });
writeFileSync(`${cwd}/notes.txt`, "hello\nsecond line\n");

const rec = new Recorder(out);
let nextId = 1;

const argv = () => [
  "omp", "acp", "--model", MODEL, "--smol", MODEL, "--slow", MODEL, "--approval-mode", "always-ask",
];

/** Answer requests from the agent (approvals, questions) the way a person in the UI would. */
function attachClient(p: JsonlProc) {
  p.onMessage((m) => {
    if (m.method === undefined || m.id === undefined) return; // not a request from the agent
    switch (m.method) {
      case "session/request_permission": {
        const opt = m.params.options?.find((o: Json) => o.kind === "allow_once") ?? m.params.options?.[0];
        log("permission", m.params.toolCall?.title, "->", opt?.optionId);
        p.send({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: opt.optionId } } });
        break;
      }
      case "elicitation/create": {
        const props: Json = m.params.requestedSchema?.properties ?? {};
        const content: Json = {};
        for (const [k, s] of Object.entries<Json>(props)) {
          if (Array.isArray(s.enum)) {
            const blue = s.enum.find((v: string) => /blue/i.test(v));
            const approve = s.enum.find((v: string) => v === "Approve") ?? s.enum.find((v: string) => /^approve/i.test(v));
            content[k] = approve ?? blue ?? s.enum.find((v: string) => !/done|other/i.test(v)) ?? s.enum[0];
          } else if (Array.isArray(s.oneOf)) {
            const blue = s.oneOf.find((v: Json) => /blue/i.test(v.const ?? v.title ?? ""));
            content[k] = (blue ?? s.oneOf[0]).const;
          } else if (s.type === "boolean") content[k] = true;
          else if (s.type === "array") content[k] = [s.items?.enum?.find((v: string) => /blue/i.test(v)) ?? s.items?.enum?.[0]];
          else if (s.type === "number" || s.type === "integer") content[k] = 1;
          else if (!k.endsWith("__other")) content[k] = "blue";
        }
        log("elicitation", JSON.stringify(m.params.message).slice(0, 80), "->", JSON.stringify(content));
        p.send({ jsonrpc: "2.0", id: m.id, result: { action: "accept", content } });
        break;
      }
      default:
        p.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `client does not support ${m.method}` } });
    }
  });
}

function request(p: JsonlProc, method: string, params: Json, timeoutMs = 120_000): Promise<Json> {
  const id = nextId++;
  const wait = p.waitFor((m) => m.id === id && (m.result !== undefined || m.error !== undefined), timeoutMs, method);
  p.send({ jsonrpc: "2.0", id, method, params });
  return wait;
}

function notify(p: JsonlProc, method: string, params: Json) {
  p.send({ jsonrpc: "2.0", method, params });
}

const isUpdate = (kind: string) => (m: Json) => m.method === "session/update" && m.params?.update?.sessionUpdate === kind;

async function prompt(p: JsonlProc, sessionId: string, text: string, during?: () => Promise<void>, timeoutMs = 300_000) {
  rec.write("note", p.n, { step: "prompt", text });
  const r = request(p, "session/prompt", { sessionId, prompt: [{ type: "text", text }] }, timeoutMs);
  if (during) await during();
  const res = await r;
  log("prompt end", JSON.stringify(res.result ?? res.error));
  await sleep(1500);
  return res;
}

async function init(p: JsonlProc) {
  return request(p, "initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: {} } },
    clientInfo: { name: "sand-spike", version: "0.0.1" },
  });
}

async function main() {
  // ---------- process 1 ----------
  const p1 = new JsonlProc(1, argv(), cwd, rec);
  attachClient(p1);
  await init(p1);
  const ns = await request(p1, "session/new", { cwd, mcpServers: [] });
  const sessionId: string = ns.result.sessionId;
  rec.write("note", 1, { sessionId, configOptionIds: ns.result.configOptions?.map((o: Json) => o.id) });
  const modelOpt = ns.result.configOptions?.find((o: Json) => o.id === "model");
  const haiku = modelOpt?.options?.flatMap((o: Json) => o.options ?? [o]).find((o: Json) => /claude-haiku-4-5$/.test(o.value));
  await request(p1, "session/set_config_option", { sessionId, configId: "model", value: haiku?.value ?? MODEL });
  await request(p1, "session/set_config_option", { sessionId, configId: "thinking", value: "low" }).catch(() => undefined);

  rec.write("note", 1, { step: "turn 1: todo, shell, edit, question" });
  await prompt(
    p1,
    sessionId,
    "Do these steps in order. 1) Use the todo tool to make a to-do list with three items: run ls, edit notes.txt, ask the user a question. " +
      "2) Run `ls -la` with the bash tool. 3) Edit notes.txt: change the first line 'hello' to 'hello world'. " +
      "4) Use the ask tool to ask me one question: which color do I prefer, with the options red and blue. " +
      "Mark each to-do item completed when it is done. 5) End with one short sentence.",
  );

  rec.write("note", 1, { step: "turn 2: subagent" });
  await prompt(
    p1,
    sessionId,
    "Use the task tool to start exactly one subagent. Its job: read notes.txt and report the first line. Then tell me what it reported, in one sentence.",
    undefined,
    360_000,
  );

  rec.write("note", 1, { step: "turn 3: steer" });
  await prompt(p1, sessionId, "Run the shell command `sleep 8; echo first` with the bash tool, then reply with one short sentence.", async () => {
    await p1.waitFor((m) => isUpdate("tool_call")(m) && /bash|sleep/i.test(JSON.stringify(m.params.update)), 120_000, "tool_call");
    await sleep(1500);
    const r = await request(p1, "_session/steering", {
      sessionId,
      prompt: [{ type: "text", text: "Also include the word BANANA in your final reply." }],
    });
    log("steer", JSON.stringify(r.result ?? r.error));
  });

  rec.write("note", 1, { step: "turn 4: interrupt" });
  const ends: string[] = [];
  p1.onMessage((m) => {
    if (m.result?.stopReason) ends.push(`prompt-response:${m.result.stopReason}`);
    if (isUpdate("tool_call_update")(m) && ["completed", "failed"].includes(m.params.update.status)) ends.push(`tool:${m.params.update.status}`);
  });
  await prompt(p1, sessionId, "Run the shell command `sleep 60; echo late` with the bash tool. After it ends, say DONE.", async () => {
    await p1.waitFor((m) => isUpdate("tool_call")(m) && /sleep 60|bash/i.test(JSON.stringify(m.params.update)), 120_000, "tool_call");
    await sleep(4000);
    ends.length = 0;
    notify(p1, "session/cancel", { sessionId });
  });
  await sleep(6000);
  rec.write("note", 1, { endEventsAfterCancel: ends });
  log("ends after cancel", ends);
  await request(p1, "_omp/usage", {}).catch(() => undefined);

  // ---------- restart, then session/resume ----------
  p1.kill("SIGKILL");
  await p1.exited;
  await sleep(1000);
  const p2 = new JsonlProc(2, argv(), cwd, rec);
  attachClient(p2);
  await init(p2);
  await request(p2, "session/list", { cwd });
  const rs = await request(p2, "session/resume", { sessionId, cwd, mcpServers: [] });
  log("resume", JSON.stringify(rs.error ?? "ok"));
  await prompt(p2, sessionId, "Which color did I choose when you asked me? Answer in one word.");
  p2.kill("SIGKILL");
  await p2.exited;

  // ---------- restart, then session/load (history replay) ----------
  const p3 = new JsonlProc(3, argv(), cwd, rec);
  attachClient(p3);
  await init(p3);
  const before = p3.seen.length;
  const ld = await request(p3, "session/load", { sessionId, cwd, mcpServers: [] }, 120_000);
  rec.write("note", 3, { loadReplayMessages: p3.seen.length - before, ok: !ld.error });
  await sleep(2000);
  p3.kill("SIGTERM");
  log("done");
  process.exit(0);
}

main().catch((e) => {
  log("FAILED", e);
  rec.write("note", 0, { failed: String(e) });
  process.exit(1);
});
