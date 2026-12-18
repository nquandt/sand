import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { AdapterEvent, type Item } from "../src/contract/session.ts";
import { OMP_CAPABILITIES, OmpRpcUiConverter, ompReplyForDecision, resolveTool } from "../src/adapters/omp/convert.ts";
import { FIXTURE, RECORDING, convertRecording, fixtureText } from "../scripts/make-fixture-omp.ts";

type Line =
  | { kind: "prompt"; promptId: string; text: string; intent: "queue" | "steer" }
  | { kind: "interrupt" }
  | { kind: "answer"; requestId: string; decision: any }
  | { kind: "restart" }
  | { kind: "event"; promptId: string | null; event: AdapterEvent };

const fixtureText0 = readFileSync(FIXTURE, "utf8");
const lines: Line[] = fixtureText0.trim().split("\n").map((l) => JSON.parse(l));
const events = lines.flatMap((l) => (l.kind === "event" ? [l.event] : []));
const END_TYPES = new Set(["turn.completed", "turn.failed", "turn.canceled"]);

function upserts<K extends Item["kind"]>(kind: K): Extract<Item, { kind: K }>[] {
  return events.flatMap((e) => (e.type === "item.upsert" && e.item.kind === kind ? [e.item as Extract<Item, { kind: K }>] : []));
}

/** The events of each turn, from turn.started to its end event. */
function turns(): { turnId: string; promptId?: string; events: AdapterEvent[]; lines: Line[] }[] {
  const out: { turnId: string; promptId?: string; events: AdapterEvent[]; lines: Line[] }[] = [];
  let current: (typeof out)[number] | null = null;
  for (const line of lines) {
    if (line.kind === "event" && line.event.type === "turn.started") {
      current = { turnId: line.event.turnId, promptId: line.event.promptId, events: [], lines: [] };
      out.push(current);
    }
    if (!current) continue;
    current.lines.push(line);
    if (line.kind === "event") {
      current.events.push(line.event);
      if (END_TYPES.has(line.event.type)) current = null;
    }
  }
  return out;
}

describe("OMP rpc-ui fixture", () => {
  test("the fixture on disk equals a fresh conversion of the recording", () => {
    expect(fixtureText(convertRecording(readFileSync(RECORDING, "utf8")))).toBe(fixtureText0);
  });

  test("the fixture is smaller than 1.5 MB and each event agrees with the schema", () => {
    expect(Buffer.byteLength(fixtureText0)).toBeLessThan(1.5 * 1024 * 1024);
    for (const e of events) expect(AdapterEvent.safeParse(e).success).toBe(true);
  });

  test("each turn has exactly one end event, and no tool call or request is open after it", () => {
    const started = events.filter((e) => e.type === "turn.started").map((e) => (e as { turnId: string }).turnId);
    expect(started).toEqual(["proc1/c7", "proc1/c9", "proc1/c11", "proc1/c13", "proc2/c19"]);
    for (const turnId of started) {
      expect(events.filter((e) => END_TYPES.has(e.type) && (e as { turnId: string }).turnId === turnId)).toHaveLength(1);
    }
    for (const turn of turns()) {
      const tools = new Map<string, string>();
      const requests = new Set<string>();
      for (const e of turn.events) {
        if (e.type === "item.upsert" && e.item.kind === "tool_call") tools.set(e.item.id, e.item.status);
        if (e.type === "request.opened") requests.add(e.request.id);
        if (e.type === "request.closed") requests.delete(e.requestId);
      }
      expect(turn.events.at(-1) && END_TYPES.has(turn.events.at(-1)!.type)).toBe(true);
      expect([...tools.entries()].filter(([, status]) => status === "running")).toEqual([]);
      expect([...requests]).toEqual([]);
    }
  });

  test("turn 3 has a steer, and the steer message has the prompt ID of the steer", () => {
    const turn3 = turns()[2]!;
    expect(turn3.promptId).toBe("p3");
    const steer = turn3.lines.find((l) => l.kind === "prompt" && l.intent === "steer");
    expect(steer).toMatchObject({ kind: "prompt", promptId: "p4", text: "Also include the word BANANA in your final reply." });
    const users = turn3.events.flatMap((e) => (e.type === "item.upsert" && e.item.kind === "user_message" ? [e.item] : []));
    expect(users.map((u) => u.promptId)).toEqual(["p3", "p4"]);
    // The bash command went to the background when the steer came. The wait tool shows its end.
    const jobs = turn3.events.flatMap((e) => (e.type === "item.upsert" && e.item.kind === "background_job" ? [e.item] : []));
    expect(jobs.map((j) => j.status)).toEqual(["running", "completed"]);
  });

  test("turn 4 ends with turn.canceled after the interrupt, and its bash call is canceled", () => {
    const turn4 = turns()[3]!;
    expect(turn4.promptId).toBe("p5");
    expect(turn4.lines.some((l) => l.kind === "interrupt")).toBe(true);
    expect(turn4.events.at(-1)).toEqual({ type: "turn.canceled", turnId: "proc1/c13" });
    const bash = turn4.events.flatMap((e) => (e.type === "item.upsert" && e.item.kind === "tool_call" ? [e.item] : [])).at(-1)!;
    expect(bash.status).toBe("canceled");
  });

  test("the to-do item has three entries, all completed at the end", () => {
    const todos = upserts("todo");
    expect(todos.length).toBeGreaterThan(1);
    expect(todos.at(-1)!.entries).toEqual([
      { text: "run ls", group: "Tasks", status: "completed" },
      { text: "edit notes.txt", group: "Tasks", status: "completed" },
      { text: "ask the user a question", group: "Tasks", status: "completed" },
    ]);
  });

  test("the edit tool call has its path and diff", () => {
    const edit = upserts("tool_call").filter((t) => t.name === "edit").at(-1)!;
    expect(edit.status).toBe("completed");
    expect(edit.detail).toEqual({ type: "edit", path: "/workspace/demo/notes.txt", diff: "-1|hello\n+1|hello world\n 2|second line" });
  });

  test("the shell tool call has its command, output and exit code", () => {
    const ls = upserts("tool_call").filter((t) => t.id === "toolu_01JGuGzRQSSQmsWjdJysFo4c").at(-1)!;
    expect(ls.detail).toMatchObject({ type: "shell", command: "ls -la", exitCode: 0 });
    expect((ls.detail as { output: string }).output).toContain("notes.txt");
  });

  test("the question request of the ask tool and its answer", () => {
    const opened = events.flatMap((e) => (e.type === "request.opened" && e.request.kind === "question" ? [e.request] : []));
    expect(opened).toHaveLength(1);
    const q = opened[0]!;
    expect(q.toolCallItemId).toBe(upserts("tool_call").find((t) => t.name === "ask")!.id);
    expect(q.allowOther).toBe(true);
    expect(q.questions?.[0]?.options).toEqual(["Red", "Blue"]);
    expect(lines).toContainEqual({ kind: "answer", requestId: q.id, decision: { type: "answer", values: [["Blue"]] } });
    expect(events).toContainEqual({ type: "request.closed", requestId: q.id, outcome: "answered" });
  });

  test("each approval links to its tool call and closes as allowed", () => {
    const permissions = events.flatMap((e) => (e.type === "request.opened" && e.request.kind === "permission" ? [e.request] : []));
    expect(permissions).toHaveLength(5);
    const tools = new Map(upserts("tool_call").map((t) => [t.id, t.name]));
    for (const p of permissions) {
      const toolName = /^Allow tool: (\S+)/.exec(p.title)![1];
      expect(tools.get(p.toolCallItemId!)).toBe(toolName);
      expect(events).toContainEqual({ type: "request.closed", requestId: p.id, outcome: "allowed" });
    }
  });

  test("the subagent item and its child tool call", () => {
    const task = upserts("tool_call").find((t) => t.name === "task")!;
    const sub = upserts("subagent").at(-1)!;
    expect(sub).toMatchObject({ id: "CivilHorse", agent: "task", parentItemId: task.id, status: "completed", title: "Read and report the first line of notes.txt" });
    const children = upserts("tool_call").filter((t) => t.parentItemId === "CivilHorse");
    expect(children.length).toBeGreaterThan(0);
    expect(children.at(-1)).toMatchObject({ name: "read", status: "completed", detail: { type: "read", path: "notes.txt" } });
  });

  test("usage events for each model call and for the session", () => {
    const calls = events.filter((e) => e.type === "usage" && e.scope === "call");
    // 17 model calls of the main agent, 2 of the subagent. The aborted call has no tokens and no event.
    expect(calls).toHaveLength(19);
    for (const c of calls) expect(c).toMatchObject({ model: "anthropic/claude-haiku-4-5" });
    const session = events.filter((e) => e.type === "usage" && e.scope === "session" && e.costUsd !== undefined);
    expect(session.length).toBeGreaterThan(0);
  });

  test("the turn of process 2 after the restart", () => {
    const restart = lines.findIndex((l) => l.kind === "restart");
    expect(restart).toBeGreaterThan(0);
    expect(lines.slice(0, restart).filter((l) => l.kind === "event" && l.event.type === "runtime.exited")).toHaveLength(1);
    const turn = turns().at(-1)!;
    expect(turn.turnId).toBe("proc2/c19");
    expect(lines.indexOf(turn.lines[0]!)).toBeGreaterThan(restart);
    expect(turn.events.at(-1)).toEqual({ type: "turn.completed", turnId: "proc2/c19", stopReason: "end" });
    const answer = turn.events.flatMap((e) => (e.type === "item.upsert" && e.item.kind === "assistant_message" ? [e.item.text] : []));
    expect(answer).toEqual(["Blue."]);
  });

  test("the final text of each assistant and reasoning item equals the sum of its deltas", () => {
    const deltas = new Map<string, string>();
    for (const e of events) if (e.type === "item.text.delta") deltas.set(e.itemId, (deltas.get(e.itemId) ?? "") + e.text);
    const finals = new Map<string, string>();
    for (const e of events) {
      if (e.type === "item.upsert" && (e.item.kind === "assistant_message" || e.item.kind === "reasoning")) {
        expect(finals.has(e.item.id)).toBe(false); // one final upsert for each text item
        finals.set(e.item.id, e.item.text);
      }
    }
    expect(deltas.size).toBeGreaterThan(0);
    expect([...deltas.keys()].sort()).toEqual([...finals.keys()].sort());
    for (const [id, text] of deltas) expect(finals.get(id)).toBe(text);
  });

  test("the item IDs of the two processes do not collide", () => {
    const users = upserts("user_message").map((u) => u.id);
    expect(new Set(users).size).toBe(users.length);
    expect(users).toContain("proc1/msg-1");
    expect(users).toContain("proc2/msg-1");
  });
});

describe("OmpRpcUiConverter without the fixture", () => {
  test("a device write (xd://) and a gateway call_tool show the tool that they really call", () => {
    expect(resolveTool("write", { path: "xd://lsp", content: JSON.stringify({ action: "hover", i: "Checking a type" }) }))
      .toEqual({ name: "lsp", args: { action: "hover" }, intent: "Checking a type" });
    const gateway = { path: "xd://mcp__default_call_tool", content: JSON.stringify({ name: "github__get_pull_request", arguments: { number: 7 } }) };
    expect(resolveTool("write", gateway)).toEqual({ name: "github__get_pull_request", args: { number: 7 } });
    expect(resolveTool("mcp__gw__call_tool", { name: "ado__list_builds", arguments: { top: 5 } })).toEqual({ name: "ado__list_builds", args: { top: 5 } });
    // A plain file, a payload that is not JSON, and a call_tool that names no tool stay as they are.
    expect(resolveTool("write", { path: "notes.txt", content: "hi" })).toEqual({ name: "write", args: { path: "notes.txt", content: "hi" } });
    expect(resolveTool("write", { path: "xd://todo", content: "not json" })).toEqual({ name: "todo", args: {} });
    expect(resolveTool("call_tool", { arguments: {} })).toEqual({ name: "call_tool", args: { arguments: {} } });

    const c = new OmpRpcUiConverter();
    c.push({ type: "agent_start" });
    const start = c.push({ type: "tool_execution_start", toolCallId: "t1", toolName: "write", args: gateway });
    expect(start).toContainEqual(expect.objectContaining({ item: expect.objectContaining({ name: "github__get_pull_request", detail: { type: "other", input: { number: 7 } } }) }));
    const end = c.push({ type: "tool_execution_end", toolCallId: "t1", toolName: "write", result: { content: [{ type: "text", text: "PR #7" }] } });
    expect(end).toContainEqual(expect.objectContaining({ item: expect.objectContaining({ name: "github__get_pull_request", status: "completed", detail: { type: "other", input: { number: 7 }, output: "PR #7" } }) }));
    const search = c.push({ type: "tool_execution_start", toolCallId: "t2", toolName: "mcp__default_tool_search", args: { query: "azure pipelines" } });
    expect(search).toContainEqual(expect.objectContaining({ item: expect.objectContaining({ detail: { type: "search", query: "azure pipelines" } }) }));
  });
  test("cancel closes the matching ask request and ignores an unknown target", () => {
    const c = new OmpRpcUiConverter();
    c.push({ type: "agent_start" });
    c.push({ type: "tool_execution_start", toolCallId: "ask-call", toolName: "ask", args: { html: "<form></form>" } });
    const opened = c.push({ type: "extension_ui_request", id: "ask-ui", method: "select", title: "Which color?", options: ["Red", "Blue"] });
    expect(opened).toContainEqual(expect.objectContaining({ type: "request.opened", request: expect.objectContaining({ id: "ask-ui", kind: "question" }) }));
    expect(c.push({ type: "extension_ui_request", method: "cancel", targetId: "missing" })).toEqual([]);
    expect(c.push({ type: "extension_ui_request", method: "cancel", targetId: "ask-ui" })).toEqual([
      { type: "request.closed", requestId: "ask-ui", outcome: "canceled" },
    ]);
  });
  test("processExited ends the open turn with one turn.failed and closes the open items", () => {
    const c = new OmpRpcUiConverter();
    c.noteCommand({ type: "prompt", commandId: "c1", promptId: "p1", text: "hi" });
    c.noteCommand({ type: "prompt", commandId: "c2", promptId: "p2", text: "later" });
    c.push({ type: "agent_start" });
    c.push({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "sleep 9" } });
    c.push({ type: "extension_ui_request", id: "r1", method: "select", title: "Allow tool: bash\nCommand: sleep 9", options: ["Approve", "Deny"] });
    const out = c.processExited(137);
    for (const e of out) expect(AdapterEvent.safeParse(e).success).toBe(true);
    expect(out.map((e) => e.type)).toEqual([
      "item.upsert", "request.closed", "turn.failed", "turn.started", "turn.failed", "runtime.exited",
    ]);
    expect(out[0]).toMatchObject({ item: { id: "t1", status: "failed" } });
    expect(out[1]).toEqual({ type: "request.closed", requestId: "r1", outcome: "canceled" });
    expect(out[2]).toMatchObject({ turnId: "proc1/c1", code: "process_exited" });
    expect(out[3]).toMatchObject({ turnId: "proc1/c2", promptId: "p2" });
    expect(c.processExited(137).map((e) => e.type)).toEqual(["runtime.exited"]);
  });

  test("approvals of parallel tool calls: a match on the content, else the sequence of the calls", () => {
    const c = new OmpRpcUiConverter();
    const opened = (m: Record<string, unknown>) =>
      c.push(m).filter((e) => e.type === "request.opened").map((e) => (e as any).request.toolCallItemId as string | undefined);
    c.noteCommand({ type: "prompt", commandId: "c1", promptId: "p1", text: "hi" });
    c.push({ type: "agent_start" });
    c.push({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls -la" } });
    c.push({ type: "tool_execution_start", toolCallId: "t2", toolName: "bash", args: { command: "git status" } });
    c.push({ type: "tool_execution_start", toolCallId: "t3", toolName: "bash", args: { command: "pwd" } });
    // The second call asks first: the content gives the match.
    expect(opened({ type: "extension_ui_request", id: "r1", method: "select", title: "Allow tool: bash\nCommand: git status", options: ["Approve", "Deny"] })).toEqual(["t2"]);
    // No content match: the oldest call that has no open request.
    expect(opened({ type: "extension_ui_request", id: "r2", method: "select", title: "Allow tool: bash\nCommand: (hidden)", options: ["Approve", "Deny"] })).toEqual(["t1"]);
    expect(opened({ type: "extension_ui_request", id: "r3", method: "select", title: "Allow tool: bash\nCommand: pwd", options: ["Approve", "Deny"] })).toEqual(["t3"]);
    // All calls have an open request: no link.
    expect(opened({ type: "extension_ui_request", id: "r4", method: "select", title: "Allow tool: bash\nCommand: ls -la", options: ["Approve", "Deny"] })).toEqual([undefined]);
    // An answer closes r1: t2 is free again.
    c.noteCommand({ type: "answer", requestId: "r1", decision: { type: "allow_once" } });
    expect(opened({ type: "extension_ui_request", id: "r5", method: "select", title: "Allow tool: bash\nCommand: git status", options: ["Approve", "Deny"] })).toEqual(["t2"]);
  });

  test("processExited after an interrupt ends the turn with turn.canceled", () => {
    const c = new OmpRpcUiConverter();
    c.noteCommand({ type: "prompt", commandId: "c1", promptId: "p1", text: "hi" });
    c.push({ type: "agent_start" });
    c.noteCommand({ type: "interrupt", commandId: "c2" });
    const out = c.processExited(null);
    expect(out.filter((e) => END_TYPES.has(e.type))).toEqual([{ type: "turn.canceled", turnId: "proc1/c1" }]);
  });

  test("a turn that omp starts itself ends at agent_end", () => {
    const c = new OmpRpcUiConverter();
    const out = [...c.push({ type: "agent_start" }), ...c.push({ type: "agent_end" })];
    expect(out).toEqual([
      { type: "turn.started", turnId: "proc1/agent-1", origin: "agent" },
      { type: "turn.completed", turnId: "proc1/agent-1", stopReason: "end" },
    ]);
  });

  test("ompReplyForDecision makes the omp reply", () => {
    const approval = { id: "r1", method: "select", title: "Allow tool: bash", options: ["Approve", "Approve bash for this session", "Deny"] };
    expect(ompReplyForDecision(approval, { type: "allow_once" })).toEqual({ type: "extension_ui_response", id: "r1", value: "Approve" });
    expect(ompReplyForDecision(approval, { type: "allow_session" })).toEqual({ type: "extension_ui_response", id: "r1", value: "Approve bash for this session" });
    expect(ompReplyForDecision(approval, { type: "deny", message: "no" })).toEqual({ type: "extension_ui_response", id: "r1", value: "Deny" });
    const question = { id: "r2", method: "select", title: "Which color?", options: ["Red", "Blue", "Other (type your own)"] };
    expect(ompReplyForDecision(question, { type: "answer", values: [["Blue"]] })).toEqual({ type: "extension_ui_response", id: "r2", value: "Blue" });
    expect(ompReplyForDecision({ id: "r3", method: "confirm" }, { type: "deny" })).toEqual({ type: "extension_ui_response", id: "r3", confirmed: false });
  });

  describe("the ask tool form, field by field (omp 18.22 asks an HTML form with one request for each step)", () => {
    const CHECKBOX_ROWS = ["GitHub", "Azure DevOps", "Octopus Deploy", "Other (type your own)", "✔ Done selecting"];
    /** A converter with an open `ask` tool call. */
    function withAsk(): OmpRpcUiConverter {
      const c = new OmpRpcUiConverter();
      c.push({ type: "agent_start" });
      c.push({ type: "tool_execution_start", toolCallId: "call_ask", toolName: "ask", args: { html: "<form></form>" } });
      return c;
    }
    function opened(c: OmpRpcUiConverter, msg: Record<string, unknown>) {
      const out = c.push({ type: "extension_ui_request", ...msg });
      return out.flatMap((e) => (e.type === "request.opened" ? [e.request] : []));
    }
    const checkbox = (id: string, checked: number[]) => ({ id, method: "select", title: "Connectors", options: CHECKBOX_ROWS, selectionMarker: "checkbox", checkedIndices: checked, markableCount: 4 });

    test("a checkbox group: one card with the checked options; the converter toggles the rows, then Done", () => {
      const c = withAsk();
      const [card] = opened(c, checkbox("s1", [0, 1]));
      expect(card!.questions).toEqual([{ id: "s1", text: "Connectors", options: ["GitHub", "Azure DevOps", "Octopus Deploy"], multiSelect: true, defaults: ["GitHub", "Azure DevOps"], optional: true }]);
      expect(card!.allowOther).toBe(true);
      // The person keeps Azure DevOps, adds Octopus Deploy and an own answer.
      expect(c.replyForDecision("s1", { type: "answer", values: [["Azure DevOps", "Octopus Deploy", "Backstage"]] })).toEqual({ type: "extension_ui_response", id: "s1", value: "GitHub" });
      expect(opened(c, checkbox("s2", [1]))).toEqual([]);
      expect(c.takeAutoReplies()).toEqual([{ type: "extension_ui_response", id: "s2", value: "Octopus Deploy" }]);
      expect(opened(c, checkbox("s3", [1, 2]))).toEqual([]);
      expect(c.takeAutoReplies()).toEqual([{ type: "extension_ui_response", id: "s3", value: "Other (type your own)" }]);
      expect(opened(c, { id: "s4", method: "input", title: "Connectors" })).toEqual([]);
      expect(c.takeAutoReplies()).toEqual([{ type: "extension_ui_response", id: "s4", value: "Backstage" }]);
      expect(opened(c, checkbox("s5", [1, 2, 3]))).toEqual([]);
      expect(c.takeAutoReplies()).toEqual([{ type: "extension_ui_response", id: "s5", value: "✔ Done selecting" }]);
      // The field is complete: the next group is a new card, even with the same options.
      expect(opened(c, checkbox("s6", []))).toHaveLength(1);
    });

    test("a checkbox group with the defaults kept: Done at once", () => {
      const c = withAsk();
      opened(c, checkbox("s1", [0, 1]));
      expect(c.replyForDecision("s1", { type: "answer", values: [["GitHub", "Azure DevOps"]] })).toEqual({ type: "extension_ui_response", id: "s1", value: "✔ Done selecting" });
    });

    test("a radio group with an own answer: the Other row, then the text", () => {
      const c = withAsk();
      const [card] = opened(c, { id: "r1", method: "select", title: "Backend", options: ["Bun", ".NET", "Other (type your own)"], selectionMarker: "radio" });
      expect(card!.questions?.[0]).toMatchObject({ options: ["Bun", ".NET"], multiSelect: false });
      expect(c.replyForDecision("r1", { type: "answer", values: [["Rust"]] })).toEqual({ type: "extension_ui_response", id: "r1", value: "Other (type your own)" });
      expect(opened(c, { id: "r2", method: "input", title: "Backend" })).toEqual([]);
      expect(c.takeAutoReplies()).toEqual([{ type: "extension_ui_response", id: "r2", value: "Rust" }]);
      // A known option goes as it is.
      opened(c, { id: "r3", method: "select", title: "Backend", options: ["Bun", ".NET", "Other (type your own)"], selectionMarker: "radio" });
      expect(c.replyForDecision("r3", { type: "answer", values: [["bun"]] })).toEqual({ type: "extension_ui_response", id: "r3", value: "Bun" });
    });

    test("a select with no Other row has no other answer; a text field can be empty", () => {
      const c = withAsk();
      const [select] = opened(c, { id: "x1", method: "select", title: "Region", options: ["East", "West"] });
      expect(select!.allowOther).toBe(false);
      c.replyForDecision("x1", { type: "answer", values: [["East"]] });
      const [notes] = opened(c, { id: "x2", method: "editor", title: "Notes", prefill: "draft" });
      expect(notes!.questions?.[0]).toMatchObject({ options: [], defaults: ["draft"], optional: true });
      expect(c.replyForDecision("x2", { type: "answer", values: [[]] })).toEqual({ type: "extension_ui_response", id: "x2", value: "" });
    });
  });

  test("the capability list agrees with the contract", () => {
    expect(OMP_CAPABILITIES).toContain("prompt.steer");
    expect(new Set(OMP_CAPABILITIES).size).toBe(OMP_CAPABILITIES.length);
  });
});
