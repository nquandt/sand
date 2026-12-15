/**
 * A fake `omp --mode rpc-ui` for the tests of the bridge. It speaks the same JSON lines as the recording of spike 0.1,
 * with fewer fields. The text of a prompt selects the script:
 *
 * - "tool": a bash tool call with an approval. "Approve" runs it; a different answer denies it.
 * - "slow": a bash tool call that runs until `abort`, the end of the standard input, or 5 seconds.
 * - "until stopped": as "slow", with no end after 5 seconds.
 * - "crash": the process stops with the exit code 3 in the turn.
 * - "question": an `ask` call with one `select` request, in the order of omp 18.22.2: the request, then
 *   `tool_execution_start`; the answer ends the call.
 * - "[sand] This sandbox was suspended" (the continuation of a park, E8a): one answer "continued: <the answer line>".
 * - else: one answer "done: <text>". With a model that is not the first model: "done: <text> [<provider>/<model>]".
 *
 * The models (0.9.3): `set_model` with a model ID that contains "rejected" fails, as omp fails for a model that it
 * does not know. A prompt with a model ID that contains "unavailable" fails as GitHub Copilot fails for a model that
 * the client integration cannot use (HTTP 400 model_not_available_for_integrator). The error text has a fake token:
 * the control plane must remove it.
 *
 * The end of the standard input (the client disconnected) acts as omp 18.22.2 (recorded with a fake model, E8a fix):
 * each open `ask` call fails with "RPC client disconnected before extension UI response completed", then omp sends
 * `cancel` for its request and an aborted model turn, and exits with 0 (no `agent_end`, no `prompt_result`). With no
 * open `ask` call, a running turn is aborted the same way (its running tool ends as aborted). SIGTERM
 * stops it with nothing more on the standard output (the default signal action, as omp).
 *
 * SAND_FAKE_OMP_LOG: a file. The fake appends its arguments and each command to it.
 */
import { appendFileSync } from "node:fs";

const log = process.env.SAND_FAKE_OMP_LOG;
const note = (value: unknown) => log && appendFileSync(log, `${JSON.stringify(value)}\n`);
note({ pid: process.pid, argv: process.argv.slice(2) });

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
const sendFlushed = (message: unknown) => {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  process.stdout.write(`${JSON.stringify(message)}\n`, (error) => error ? reject(error) : resolve());
  return promise;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let model = { provider: "fake", id: "model-1" };
let messages = 0;
let calls = 0;
let running: { promptId: string; aborted: boolean; wake: (() => void) | null } | null = null;
const answers = new Map<string, (value: any) => void>();
/** The open `ask` dialogs: the request ID and the tool call ID. */
const asks = new Map<string, string>();
function waitForAnswer(id: string): Promise<any> {
  const { promise, resolve } = Promise.withResolvers<any>();
  answers.set(id, resolve);
  return promise;
}

/**
 * The end of the standard input: the order of omp 18.22.2 (`RpcPendingExtensionRequests.rejectAll` for the open `ask`
 * dialogs, then the abort of the agent), and the exit with 0. A running turn gets no `agent_end` and no `prompt_result`.
 */
async function disconnected() {
  const turn = running;
  if (turn && !asks.size) {
    // The abort of the agent ends a running tool (as "slow"), and the model turn ends as aborted. `running` is null
    // first: the script of the prompt stops after its tool and sends no end of the prompt.
    running = null;
    turn.aborted = true;
    turn.wake?.();
    await sleep(0);
    const aborted = { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted" };
    const abortedId = `msg-${++messages}`;
    send({ type: "message_start", messageId: abortedId, message: aborted });
    send({ type: "message_end", messageId: abortedId, message: aborted });
    send({ type: "turn_end", message: aborted });
  }
  for (const [requestId, toolCallId] of asks) {
    const error = "RPC client disconnected before extension UI response completed";
    const result = { content: [{ type: "text", text: error }], details: {} };
    send({ type: "extension_ui_request", id: `widget_${requestId}`, method: "setWidget", widgetKey: "autoresearch" });
    send({ type: "tool_execution_end", toolCallId, toolName: "ask", result, isError: true });
    const resultId = `msg-${++messages}`;
    send({ type: "message_start", messageId: resultId, message: { role: "toolResult", toolCallId, toolName: "ask", ...result, isError: true } });
    send({ type: "message_end", messageId: resultId, message: { role: "toolResult", toolCallId, toolName: "ask", ...result, isError: true } });
    send({ type: "extension_ui_request", id: `cancel_${requestId}`, method: "cancel", targetId: requestId });
    send({ type: "turn_end" });
    send({ type: "turn_start" });
    const aborted = { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted" };
    const abortedId = `msg-${++messages}`;
    send({ type: "message_start", messageId: abortedId, message: aborted });
    send({ type: "message_end", messageId: abortedId, message: aborted });
    send({ type: "turn_end", message: aborted });
  }
  asks.clear();
  await sleep(20);
  process.exit(0);
}

async function say(text: string) {
  const messageId = `msg-${++messages}`;
  send({ type: "message_start", messageId, message: { role: "assistant", content: [] } });
  const parts = text.match(/.{1,6}/gs) ?? [""];
  for (const delta of parts) {
    send({ type: "message_update", messageId, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
    await sleep(15);
  }
  send({ type: "message_update", messageId, assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text } });
  send({ type: "message_end", messageId, message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", usage: { input: 5, output: 7, totalTokens: 12 } } });
}

async function tool(command: string, wait: (turn: NonNullable<typeof running>) => Promise<{ ok: boolean; text: string }>) {
  const turn = running!;
  const id = `call_${++calls}`;
  const messageId = `msg-${++messages}`;
  send({ type: "message_start", messageId, message: { role: "assistant", content: [] } });
  send({ type: "message_update", messageId, assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id, name: "bash", arguments: { command } } } });
  send({ type: "message_end", messageId, message: { role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }], stopReason: "toolUse" } });
  send({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } });
  const result = await wait(turn);
  send({
    type: "tool_execution_end", toolCallId: id, toolName: "bash", isError: !result.ok,
    result: { content: [{ type: "text", text: result.text }], details: result.ok ? { trace: { status: 0 } } : {} },
  });
  return result.ok;
}

async function prompt(id: string, text: string) {
  send({ id, type: "response", command: "prompt", success: true });
  running = { promptId: id, aborted: false, wake: null };
  const turn = running;
  send({ type: "agent_start" });
  send({ type: "message_start", messageId: `msg-${++messages}`, message: { role: "user", content: [{ type: "text", text }] } });
  send({ type: "message_end", messageId: `msg-${messages}`, message: { role: "user", content: [{ type: "text", text }] } });
  note({ prompt: text, model: `${model.provider}/${model.id}` });
  if (model.id.includes("unavailable")) {
    const error = `400 {"error":{"message":"The requested model is not supported.","code":"model_not_available_for_integrator","param":"model","type":"invalid_request_error"}} request: authorization: Bearer ghu_FAKEFAKEFAKEFAKEFAKE1234`;
    const messageId = `msg-${++messages}`;
    send({ type: "message_start", messageId, message: { role: "assistant", content: [] } });
    send({ type: "message_end", messageId, message: { role: "assistant", content: [], stopReason: "error", errorMessage: error } });
    running = null;
    send({ type: "agent_end" });
    send({ type: "prompt_result", id, agentInvoked: true, status: "error", error, sessionSettled: true });
    send({ type: "session_settled" });
    return;
  }
  if (text.startsWith("[sand] This sandbox was suspended")) {
    await say(`continued: ${text.split("\n")[1]}`);
    return end(id, "completed");
  }
  if (text.includes("kill shell child")) {
    const toolCallId = `call_${++calls}`;
    await sendFlushed({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "bun test" } });
    const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    child.kill("SIGKILL");
    const childExit = await child.exited;
    note({ childExit, childSignal: child.signalCode });
    await sendFlushed({
      type: "tool_execution_end", toolCallId, toolName: "bash", isError: true,
      result: { content: [{ type: "text", text: "Command aborted" }] },
    });
    process.exit(0);
  }
  if (text.includes("crash")) {
    await say("I start, then I stop.");
    process.exit(3);
  }
  if (text.includes("question")) {
    const id = `call_${++calls}`;
    const messageId = `msg-${++messages}`;
    send({ type: "message_start", messageId, message: { role: "assistant", content: [] } });
    send({ type: "message_update", messageId, assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id, name: "ask", arguments: { question: "Which color?" } } } });
    send({ type: "message_end", messageId, message: { role: "assistant", content: [{ type: "toolCall", id, name: "ask", arguments: { question: "Which color?" } }], stopReason: "toolUse" } });
    const requestId = `question_${calls}`;
    send({ type: "extension_ui_request", id: requestId, method: "select", title: "Which color?", options: ["Red", "Blue", "Other (type your own)"] });
    send({ type: "tool_execution_start", toolCallId: id, toolName: "ask", args: { question: "Which color?" } });
    asks.set(requestId, id);
    const answer = await waitForAnswer(requestId);
    asks.delete(requestId);
    send({ type: "tool_execution_end", toolCallId: id, toolName: "ask", isError: false, result: { content: [{ type: "text", text: answer.value }] } });
    await say(`I chose ${answer.value}.`);
  } else if (text.includes("tool")) {
    const ok = await tool("ls -la", async () => {
      const requestId = `req_${calls}`;
      send({ type: "extension_ui_request", id: requestId, method: "select", title: "Allow tool: bash\nCommand: ls -la", options: ["Approve", "Approve bash for this session", "Deny"] });
      const answer = await waitForAnswer(requestId);
      if (answer.value === "Approve" || answer.value === "Approve bash for this session") return { ok: true, text: "total 0\nnotes.txt" };
      return { ok: false, text: "The user denied the tool call." };
    });
    if (turn.aborted) return end(id, "aborted");
    await say(ok ? "The folder has notes.txt." : "I did not run the command.");
  } else if (text.includes("slow") || text.includes("until stopped")) {
    const endless = text.includes("until stopped");
    await tool("sleep 30", (t) => new Promise((resolve) => {
      const timer = endless ? undefined : setTimeout(() => resolve({ ok: true, text: "slept" }), 5000);
      t.wake = () => (clearTimeout(timer), resolve({ ok: false, text: "Command aborted" }));
    }));
    if (turn.aborted) return end(id, "aborted");
    await say("The command ended.");
  } else {
    await say(`done: ${text}${model.id === "model-1" ? "" : ` [${model.provider}/${model.id}]`}`);
  }
  end(id, "completed");
}

function end(id: string, status: "completed" | "aborted") {
  if (running?.promptId !== id) return;
  running = null;
  send({ type: "agent_end" });
  send({ type: "prompt_result", id, agentInvoked: true, status, sessionSettled: true });
  send({ type: "session_settled" });
}

function respond(m: any, data?: unknown) {
  send({ id: m.id, type: "response", command: m.type, success: true, ...(data === undefined ? {} : { data }) });
}

async function handle(m: any) {
  note(m);
  switch (m.type) {
    case "prompt":
      void prompt(m.id, String(m.message));
      return;
    case "abort": {
      const turn = running;
      if (turn) {
        turn.aborted = true;
        turn.wake?.();
        for (const [requestId, resolve] of answers) {
          answers.delete(requestId);
          resolve({ cancelled: true });
        }
      }
      respond(m);
      if (turn) setTimeout(() => end(turn.promptId, "aborted"), 10);
      return;
    }
    case "extension_ui_response":
      answers.get(m.id)?.(m);
      answers.delete(m.id);
      return;
    case "get_state":
      return respond(m, { sessionId: "fake-session", sessionFile: "/state/home/.omp/agent/sessions/fake.jsonl", model, thinkingLevel: "off" });
    case "get_available_models":
      return respond(m, { models: [{ provider: "fake", id: "model-1", name: "Model 1" }, { provider: "fake", id: "model-2", name: "Model 2" }] });
    case "get_available_thinking_levels":
      return respond(m, { levels: ["off", "low", "high"] });
    case "get_session_stats":
      return respond(m, { sessionId: "fake-session", sessionFile: "/state/home/.omp/agent/sessions/fake.jsonl", tokens: { input: 5, output: 7 }, cost: 0.001 });
    case "set_model":
      if (String(m.modelId).includes("rejected")) {
        return send({ id: m.id, type: "response", command: m.type, success: false, error: `Model not found: ${m.provider}/${m.modelId}` });
      }
      model = { provider: String(m.provider), id: String(m.modelId) };
      return respond(m, model);
    case "set_thinking_level":
      send({ type: "thinking_level_changed", thinkingLevel: m.level });
      return respond(m);
    default:
      return respond(m);
  }
}

send({ type: "ready", protocolVersion: 1 });
let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  let end: number;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    if (line) await handle(JSON.parse(line));
  }
}
await disconnected();
