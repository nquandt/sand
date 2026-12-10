import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AdapterEvent, Item } from "../src/contract/session.ts";
import { ClaudeSdkConverter, claudePermissionModeForApproval, decisionToCanUseToolResult, type ClaudePermissionContext } from "../src/adapters/claude/convert.ts";
import { FIXTURES, FIXTURE_FILES, RECORDINGS, convertRecording, serialize, type FixtureLine } from "../scripts/make-fixture-claude.ts";

const sdk = convertRecording(join(RECORDINGS, "sdk.jsonl"));
const cli = convertRecording(join(RECORDINGS, "cli.jsonl"));
const run1 = convertRecording(join(RECORDINGS, "cli-run1-steer-now.jsonl"));

type Ev = Extract<FixtureLine, { kind: "event" }>;
const events = (lines: FixtureLine[]) => lines.filter((l): l is Ev => l.kind === "event").map((l) => l.event);
const items = (lines: FixtureLine[]) =>
  events(lines).flatMap((e) => (e.type === "item.upsert" ? [e.item] : []));
const lastOf = <K extends Item["kind"]>(lines: FixtureLine[], kind: K) => {
  const m = new Map<string, Extract<Item, { kind: K }>>();
  for (const i of items(lines)) if (i.kind === kind) m.set(i.id, i as Extract<Item, { kind: K }>);
  return m;
};
const isEnd = (e: AdapterEvent) => e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.canceled";

/**
 * Walks the events and checks the turn rules: exactly one start and one end for each turn, no
 * overlap, and no open request or tool call of the main agent at the end of a turn.
 */
function checkTurns(lines: FixtureLine[]) {
  const ends = new Map<string, number>();
  const starts = new Map<string, Extract<AdapterEvent, { type: "turn.started" }>>();
  const tools = new Map<string, Extract<Item, { kind: "tool_call" }>>();
  const requests = new Set<string>();
  let open: string | null = null;
  for (const e of events(lines)) {
    if (e.type === "turn.started") {
      expect(open).toBeNull();
      expect(starts.has(e.turnId)).toBe(false);
      starts.set(e.turnId, e);
      open = e.turnId;
    } else if (isEnd(e)) {
      expect("turnId" in e && e.turnId).toBe(open!);
      const id = (e as { turnId: string }).turnId;
      ends.set(id, (ends.get(id) ?? 0) + 1);
      expect([...requests]).toEqual([]);
      const running = [...tools.values()].filter((t) => t.status === "running" && !t.parentItemId);
      expect(running.map((t) => t.id)).toEqual([]);
      open = null;
    } else if (e.type === "request.opened") requests.add(e.request.id);
    else if (e.type === "request.closed") requests.delete(e.requestId);
    else if (e.type === "item.upsert" && e.item.kind === "tool_call") tools.set(e.item.id, e.item);
  }
  expect(open).toBeNull();
  for (const id of starts.keys()) expect(ends.get(id)).toBe(1);
  return { starts: [...starts.values()] };
}

describe("Claude converter: the SDK recording", () => {
  test("each event is valid and each turn has exactly one end", () => {
    const { starts } = checkTurns(sdk.lines);
    // 5 prompts: p2 is a steer in turn p1, so 4 turns.
    expect(starts.map((s) => [s.turnId, s.origin])).toEqual([
      ["turn-p1", "prompt"], ["turn-p3", "prompt"], ["turn-p4", "prompt"], ["turn-p5", "prompt"],
    ]);
  });

  test("the to-do list comes from TaskCreate and TaskUpdate", () => {
    const todos = items(sdk.lines).filter((i) => i.kind === "todo");
    expect(todos.length).toBe(6);
    expect(new Set(todos.map((t) => t.id)).size).toBe(1);
    expect(todos[2]).toMatchObject({ entries: [{ text: "stamp", status: "pending" }, { text: "edit", status: "pending" }, { text: "count", status: "pending" }] });
    expect(todos[5]).toMatchObject({ entries: [{ text: "stamp", status: "completed" }, { text: "edit", status: "completed" }, { text: "count", status: "completed" }] });
  });

  test("two approvals in turn 1, the question with its answer, and the approval of turn 2", () => {
    const opened = events(sdk.lines).flatMap((e) => (e.type === "request.opened" ? [e.request] : []));
    expect(opened.map((r) => [r.kind, r.title])).toEqual([
      ["permission", "Bash: date > stamp.txt && cat notes.txt"],
      ["permission", "Edit: /workspace/demo-sdk/notes.txt"],
      ["question", "Which color?"],
      ["permission", "Bash: sleep 20 && date > late.txt"],
    ]);
    for (const r of opened) expect(r.toolCallItemId).toMatch(/^toolu_/);
    expect(opened[2]!.questions).toEqual([{ id: "q1", header: "Color", text: "Which color?", options: ["Red", "Blue"], multiSelect: false }]);
    const answers = sdk.lines.filter((l) => l.kind === "answer");
    expect(answers.map((a) => (a as { decision: unknown }).decision)).toEqual([
      { type: "allow_once" }, { type: "allow_once" }, { type: "answer", values: [["Blue"]] }, { type: "allow_once" },
    ]);
    const closed = events(sdk.lines).flatMap((e) => (e.type === "request.closed" ? [e.outcome] : []));
    expect(closed).toEqual(["allowed", "allowed", "answered", "allowed"]);
    // The decision gives the same canUseTool result as the recorded answer of the driver.
    expect(sdk.answers.length).toBe(4);
    for (const a of sdk.answers) expect(a.produced).toEqual(a.recorded);
    for (const a of cli.answers) expect({ ...a.produced, toolUseID: undefined }).toEqual({ ...a.recorded, toolUseID: undefined });
  });

  test("the subagent has the Agent tool call as parent and child tool calls", () => {
    const sub = [...lastOf(sdk.lines, "subagent").values()];
    expect(sub.length).toBe(1);
    const agentCall = lastOf(sdk.lines, "tool_call").get(sub[0]!.parentItemId!);
    expect(agentCall).toMatchObject({ name: "Agent", status: "completed" });
    expect(sub[0]).toMatchObject({ agent: "general-purpose", status: "completed", native: { harness: "claude", version: 1, data: { taskId: sub[0]!.id } } });
    const children = [...lastOf(sdk.lines, "tool_call").values()].filter((t) => t.parentItemId === sub[0]!.id);
    expect(children.map((c) => [c.name, c.status, c.detail])).toEqual([
      ["Bash", "completed", { type: "shell", command: "wc -l notes.txt", output: "3 notes.txt", exitCode: 0 }],
    ]);
  });

  test("the tool details", () => {
    const tools = [...lastOf(sdk.lines, "tool_call").values()];
    const byName = (n: string) => tools.find((t) => t.name === n)!;
    expect(byName("Read").detail).toEqual({ type: "read", path: "/workspace/demo-sdk/notes.txt" });
    expect(byName("Edit").detail).toEqual({
      type: "edit", path: "/workspace/demo-sdk/notes.txt",
      diff: "--- /workspace/demo-sdk/notes.txt\n+++ /workspace/demo-sdk/notes.txt\n@@ -1,3 +1,3 @@\n-hello\n+hello world\n line two\n line three\n",
    });
    expect(byName("Bash").detail).toMatchObject({ type: "shell", command: "date > stamp.txt && cat notes.txt", exitCode: 0 });
  });

  test("the steer goes into the open turn and does not start a turn", () => {
    const i = sdk.lines.findIndex((l) => l.kind === "prompt" && l.intent === "steer");
    expect(sdk.lines[i]).toMatchObject({ promptId: "p2", text: "Also: end your final line with the word BANANA." });
    expect(sdk.lines[i + 1]).toMatchObject({ kind: "event", promptId: "p1", event: { type: "item.upsert", item: { kind: "user_message", promptId: "p2" } } });
    expect(events(sdk.lines).some((e) => e.type === "turn.started" && e.promptId === "p2")).toBe(false);
    const final = items(sdk.lines).filter((it) => it.kind === "assistant_message").find((it) => it.text.includes("BANANA"));
    expect(final?.text).toBe("You picked Blue. BANANA");
  });

  test("the interrupt ends turn 2 with turn.canceled and cancels the Bash tool call", () => {
    const i = sdk.lines.findIndex((l) => l.kind === "interrupt");
    const after = sdk.lines.slice(i).filter((l): l is Ev => l.kind === "event").map((l) => l.event);
    expect(after.find(isEnd)).toEqual({ type: "turn.canceled", turnId: "turn-p3" });
    expect(lastOf(sdk.lines, "tool_call").get("toolu_018Ycxbzc7ecXXPwansFqovT")?.status).toBe("canceled");
    expect(after.filter(isEnd).length).toBe(3); // p3, p4, p5
  });

  test("the model change gives config.changed, and turn 3 runs on Sonnet", () => {
    const configs = events(sdk.lines).flatMap((e) => (e.type === "config.changed" ? [e.config] : []));
    expect(configs[0]!.models.find((m) => m.id === "sonnet")).toEqual({
      id: "sonnet", label: "Sonnet", resolved: "claude-sonnet-5-5", effortLevels: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(configs.map((c) => c.model)).toEqual([undefined, "claude-haiku-4-5", "sonnet", "claude-haiku-4-5"]);
    const usage = events(sdk.lines).filter((e) => e.type === "usage");
    expect(usage.map((u) => [u.scope, u.model])).toEqual([
      ["turn", "claude-haiku-4-5"], ["turn", "claude-haiku-4-5"], ["turn", "claude-sonnet-5-5"],
      ["session", "claude-sonnet-5-5"], ["turn", "claude-haiku-4-5"], ["session", "claude-haiku-4-5"],
    ]);
    expect(usage[3]).toMatchObject({ contextUsed: 42929, contextSize: 1000000 });
    expect(usage[0]).toMatchObject({ inputTokens: 76, outputTokens: 1973, cacheReadTokens: 261338, cacheWriteTokens: 10672 });
  });

  test("the turn after the resume (process 2)", () => {
    const i = sdk.lines.findIndex((l) => l.kind === "restart");
    expect(sdk.lines[i - 1]).toMatchObject({ kind: "event", event: { type: "runtime.exited" } });
    const after = sdk.lines.slice(i).filter((l): l is Ev => l.kind === "event").map((l) => l.event);
    expect(after[0]).toEqual({ type: "turn.started", turnId: "turn-p5", origin: "prompt", promptId: "p5" });
    expect(after.find(isEnd)).toEqual({ type: "turn.completed", turnId: "turn-p5", stopReason: "end" });
    const text = after.flatMap((e) => (e.type === "item.upsert" && e.item.kind === "assistant_message" ? [e.item.text] : []));
    expect(text).toEqual(["You picked Blue, and you asked me to end with BANANA."]);
  });

  for (const [name, conv] of [["sdk", sdk], ["cli", cli]] as const) {
    test(`${name}: the final text of each message equals the concatenation of its deltas`, () => {
      const deltas = new Map<string, string>();
      const finals = new Map<string, string>();
      for (const e of events(conv.lines)) {
        if (e.type === "item.text.delta") deltas.set(e.itemId, (deltas.get(e.itemId) ?? "") + e.text);
        if (e.type === "item.upsert" && (e.item.kind === "assistant_message" || e.item.kind === "reasoning")) finals.set(e.item.id, e.item.text);
      }
      expect(deltas.size).toBeGreaterThan(10);
      for (const [id, text] of deltas) expect(finals.get(id)).toBe(text);
    });
  }
});

describe("Claude converter: the stream-json recordings", () => {
  test("cli.jsonl gives the same flow as the SDK", () => {
    const { starts } = checkTurns(cli.lines);
    expect(starts.length).toBe(4);
    const ends = events(cli.lines).filter(isEnd).map((e) => e.type);
    expect(ends).toEqual(["turn.completed", "turn.canceled", "turn.completed", "turn.completed"]);
    expect([...lastOf(cli.lines, "subagent").values()][0]).toMatchObject({ agent: "general-purpose", status: "completed" });
  });

  test("run 1: an agent result after the resume does not end the user turn", () => {
    checkTurns(run1.lines);
    const i = run1.lines.findIndex((l) => l.kind === "restart");
    const after = run1.lines.slice(i).filter((l): l is Ev => l.kind === "event").map((l) => l.event);
    expect(after.filter((e) => e.type === "turn.started" || isEnd(e)).map((e) => e.type)).toEqual(["turn.started", "turn.completed"]);
    const text = after.flatMap((e) => (e.type === "item.upsert" && e.item.kind === "assistant_message" ? [e.item.text] : []));
    expect(text.join(" ")).toContain("BANANA");
    // The background job of turn 3 ends as canceled when process 1 stops.
    expect(lastOf(run1.lines, "background_job").get("bmp62ow87")?.status).toBe("canceled");
  });
});

describe("Claude converter: units", () => {
  test("approval mode maps auto to bypassPermissions and ask to default", () => {
    expect(claudePermissionModeForApproval("auto")).toBe("bypassPermissions");
    expect(claudePermissionModeForApproval("ask")).toBe("default");
  });
  const result = (extra: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", stop_reason: "end_turn", usage: {}, uuid: "r1", ...extra });

  test("an agent turn with no prompt gets origin agent; its result ends only that turn", () => {
    const c = new ClaudeSdkConverter();
    const agent = c.push(result({ origin: { kind: "task-notification" } }));
    expect(agent.filter((e) => e.type === "turn.started" || isEnd(e))).toEqual([
      { type: "turn.started", turnId: "turn-agent-r1", origin: "agent" },
      { type: "turn.completed", turnId: "turn-agent-r1", stopReason: "end" },
    ]);
    c.promptSent("p1", "hi");
    expect(c.push(result({ origin: { kind: "task-notification" }, uuid: "r2" }))).toEqual([]);
    expect(c.promptId).toBe("p1");
    expect(c.push(result({ uuid: "r3" })).filter(isEnd)).toEqual([{ type: "turn.completed", turnId: "turn-p1", stopReason: "end" }]);
  });

  test("a prompt during a turn waits for the next turn", () => {
    const c = new ClaudeSdkConverter();
    c.promptSent("p1", "a");
    expect(c.promptSent("p2", "b")).toEqual([]);
    c.push(result());
    const next = c.push({ type: "stream_event", uuid: "u", event: { type: "message_start", message: { id: "m" } } });
    expect(next[0]).toEqual({ type: "turn.started", turnId: "turn-p2", origin: "prompt", promptId: "p2" });
  });

  test("the process exit closes the open request, the tool call, and the turn with one end", () => {
    const c = new ClaudeSdkConverter();
    c.promptSent("p1", "x");
    c.push({ type: "assistant", uuid: "a", message: { id: "m", content: [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/a" } }] } });
    c.canUseTool({ toolName: "Write", input: { file_path: "/a" }, toolUseID: "t1", requestId: "r1" });
    const out = c.processExited(1);
    expect(out).toEqual([
      { type: "request.closed", requestId: "r1", outcome: "canceled" },
      { type: "item.upsert", item: { kind: "tool_call", id: "t1", name: "Write", status: "canceled", detail: { type: "write", path: "/a" } } },
      { type: "turn.failed", turnId: "turn-p1", message: "Claude Code stopped (code 1)", code: "process_exited" },
      { type: "runtime.exited", code: 1 },
    ]);
    expect(c.busy).toBe(false);
  });

  test("decisions become canUseTool results", () => {
    const ctx: ClaudePermissionContext = {
      toolName: "Bash", input: { command: "ls" }, toolUseID: "t1",
      suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "localSettings" }],
    };
    expect(decisionToCanUseToolResult({ type: "allow_session" }, ctx)).toEqual({
      behavior: "allow", updatedInput: { command: "ls" }, toolUseID: "t1",
      updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], behavior: "allow", destination: "session" }],
    });
    expect(decisionToCanUseToolResult({ type: "deny", message: "no" }, ctx)).toEqual({ behavior: "deny", message: "no", toolUseID: "t1" });
    const q: ClaudePermissionContext = { toolName: "AskUserQuestion", input: { questions: [{ question: "A?" }, { question: "B?" }] } };
    expect(decisionToCanUseToolResult({ type: "answer", values: [["x"], ["y", "z"]] }, q)).toEqual({
      behavior: "allow", updatedInput: { questions: [{ question: "A?" }, { question: "B?" }], answers: { "A?": "x", "B?": "y, z" } },
    });
  });
});

describe("Claude fixtures", () => {
  for (const f of FIXTURE_FILES) {
    test(`${f.fixture} on disk equals a fresh conversion`, () => {
      const fresh = serialize(convertRecording(join(RECORDINGS, f.recording)).lines);
      const disk = readFileSync(join(FIXTURES, f.fixture), "utf8").replace(/\r\n/g, "\n");
      expect(disk).toBe(fresh);
      expect(Buffer.byteLength(disk)).toBeLessThan(1.5 * 1024 * 1024);
    });
  }
});
