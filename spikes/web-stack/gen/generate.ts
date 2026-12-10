// Makes a synthetic recorded session in the shapes of docs/ui-architecture.md section 8.
// Run: bun gen/generate.ts [--seed 7] [--items 5000] [--out data]
// Output (JSON lines, one StreamEvent for each line):
//   session.jsonl  durable item.upsert events for 5,000 items (some tool calls: running, then completed)
//   tail.jsonl     the last 50 top-level items with their children (the "snapshot" of section 9)
//   live.jsonl     the live part: 50 tool calls running -> completed, then 300 draft frames and the final upsert
//   live-final.txt the final text of the live assistant message (to check the result)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Item, StreamEvent, ToolDetail } from "../shared/types.ts";

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : def;
};
const SEED = Number(arg("seed", "7"));
const N_ITEMS = Number(arg("items", "5000"));
const OUT = arg("out", join(import.meta.dir, "..", "data"));

// mulberry32: a small seeded random number generator.
let s = SEED >>> 0;
const rnd = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const times = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));

const WORDS = ("the a control plane sandbox bridge session stream event cursor token request reducer store " +
  "item transcript harness adapter prompt queue turn checkpoint commit branch repository test build error " +
  "value function type schema route handler client server retry timeout config file path change result " +
  "we it this that is are was can should must will then when because so and or with from to for in on of").split(" ");
const IDENTS = ["applyEvent", "TranscriptStore", "parseFrame", "sessionId", "lastSeq", "bridgeToken", "handleResync",
  "commandReceipts", "createSandbox", "readStream", "upsertItem", "toolDetail", "draftText", "followBottom"];
const PATHS = ["src/control/server.ts", "src/control/sessions.ts", "src/bridge/main.ts", "src/bridge/adapter/omp.ts",
  "src/cli/main.ts", "src/harness/registry.ts", "src/web/index.html", "test/control/sessions.test.ts",
  "packages/contracts/src/stream.ts", "packages/client-runtime/src/reducer.ts", "infra/main.bicep", "docs/turns.md"];

const sentence = () => {
  const w = times(int(6, 22), () => pick(WORDS));
  if (rnd() < 0.3) w[int(0, w.length - 1)] = "`" + pick(IDENTS) + "`";
  if (rnd() < 0.1) w[int(0, w.length - 1)] = "**" + pick(WORDS) + "**";
  const t = w.join(" ");
  return t[0]!.toUpperCase() + t.slice(1) + ".";
};
const paragraph = () => times(int(1, 5), sentence).join(" ");

const tsLine = (depth: number) => {
  const ind = "  ".repeat(depth);
  return ind + pick([
    `const ${pick(IDENTS)} = await ${pick(IDENTS)}(${pick(IDENTS)}, { seq: ${int(1, 9999)} });`,
    `if (!${pick(IDENTS)}) throw new Error("${pick(WORDS)} ${pick(WORDS)} missing");`,
    `for (const e of events) ${pick(IDENTS)}.apply(e);`,
    `return { ok: true, value: ${pick(IDENTS)} };`,
    `// ${sentence()}`,
    `export function ${pick(IDENTS)}(input: string): number {`,
    `log.info("${pick(WORDS)}", { id: ${pick(IDENTS)}.id });`,
  ]);
};
const codeBlock = () => {
  const lang = pick(["ts", "ts", "bash", "json", "diff"]);
  const n = int(4, 40);
  let body: string[];
  if (lang === "bash") body = times(n, () => `$ sand ${pick(["new", "send", "wait", "result", "pull"])} task${int(1, 9)} --json`);
  else if (lang === "json") body = ["{", ...times(n, (i) => `  "${pick(IDENTS)}${i}": ${int(0, 999)},`), `  "end": true`, "}"];
  else if (lang === "diff") body = times(n, () => pick(["+", "-", " "]) + tsLine(1));
  else body = times(n, () => tsLine(int(0, 3)));
  return "```" + lang + "\n" + body.join("\n") + "\n```";
};
const markdown = (blocks: number) => {
  const out: string[] = [];
  for (let i = 0; i < blocks; i++) {
    const r = rnd();
    if (r < 0.45) out.push(paragraph());
    else if (r < 0.6) out.push(times(int(2, 6), () => "- " + sentence()).join("\n"));
    else if (r < 0.68) out.push("## " + sentence().slice(0, 40));
    else if (r < 0.73) out.push("| File | Change | Lines |\n| --- | --- | --- |\n" +
      times(int(2, 6), () => `| \`${pick(PATHS)}\` | ${pick(WORDS)} ${pick(WORDS)} | ${int(1, 400)} |`).join("\n"));
    else out.push(codeBlock());
  }
  return out.join("\n\n");
};

const shellOutput = (lines: number) => {
  const kind = pick(["test", "git", "ls", "tsc", "build"]);
  return times(lines, (i) => {
    switch (kind) {
      case "test": return rnd() < 0.05 ? `(fail) ${pick(IDENTS)} > ${sentence()} [${int(1, 900)}.${int(10, 99)}ms]`
        : `(pass) ${pick(IDENTS)} > ${pick(WORDS)} ${pick(WORDS)} ${pick(WORDS)} [${int(0, 90)}.${int(10, 99)}ms]`;
      case "git": return `${(int(0, 0xfffffff) >>> 0).toString(16).padStart(7, "0")} ${sentence()}`;
      case "ls": return `-rw-r--r-- 1 sand sand ${String(int(10, 99999)).padStart(6)} Nov ${int(1, 24)} 12:${String(int(0, 59)).padStart(2, "0")} ${pick(PATHS)}`;
      case "tsc": return `${pick(PATHS)}(${int(1, 900)},${int(1, 80)}): error TS${int(2300, 2800)}: Type '${pick(IDENTS)}' is not assignable to type 'string'.`;
      default: return `[${String(i).padStart(3)}] ${pick(["compile", "bundle", "emit", "copy"])} ${pick(PATHS)} ${int(1, 300)} kB`;
    }
  }).join("\n");
};
const unifiedDiff = (path: string) => {
  const hunks = int(1, 4);
  const out = [`--- a/${path}`, `+++ b/${path}`];
  let line = int(1, 50);
  for (let h = 0; h < hunks; h++) {
    const ctx = times(3, () => tsLine(1));
    const del = times(int(0, 12), () => tsLine(int(1, 2)));
    const add = times(int(1, 18), () => tsLine(int(1, 2)));
    out.push(`@@ -${line},${ctx.length + del.length + 3} +${line},${ctx.length + add.length + 3} @@`);
    out.push(...ctx.map((l) => " " + l), ...del.map((l) => "-" + l), ...add.map((l) => "+" + l), ...times(3, () => " " + tsLine(1)));
    line += int(20, 120);
  }
  return out.join("\n");
};

let idn = 0;
const newId = (p: string) => `${p}_${(++idn).toString(36).padStart(5, "0")}`;

const toolDetail = (): { name: string; detail: ToolDetail } => {
  const r = rnd();
  if (r < 0.4) return { name: "bash", detail: { type: "shell", command: pick(["bun test", "git log --oneline -n 80", "ls -la src", "bun run typecheck", "bun run build"]) + (rnd() < 0.3 ? " 2>&1 | tail -n 200" : ""), cwd: "/workspace/sand", output: shellOutput(int(5, 200)), exitCode: rnd() < 0.15 ? 1 : 0 } };
  if (r < 0.55) return { name: "read", detail: { type: "read", path: pick(PATHS) } };
  if (r < 0.7) { const p = pick(PATHS); return { name: "edit", detail: { type: "edit", path: p, diff: unifiedDiff(p) } }; }
  if (r < 0.75) return { name: "write", detail: { type: "write", path: pick(PATHS) } };
  if (r < 0.85) return { name: "grep", detail: { type: "search", query: pick(IDENTS), resultCount: int(0, 60) } };
  if (r < 0.9) return { name: "fetch", detail: { type: "fetch", url: `https://example.com/docs/${pick(WORDS)}/${int(1, 99)}` } };
  return { name: "mcp__" + pick(["github", "azure", "docs"]) + "__" + pick(["search", "get", "list"]), detail: { type: "other", title: sentence().slice(0, 50), input: { q: pick(IDENTS), limit: int(1, 50) }, output: { results: times(int(1, 6), () => ({ id: int(1, 9999), title: sentence() })) } } };
};
const toolCall = (parentItemId?: string): Extract<Item, { kind: "tool_call" }> => {
  const { name, detail } = toolDetail();
  const failed = rnd() < 0.05;
  return { kind: "tool_call", id: newId("tool"), name, status: failed ? "failed" : "completed", detail, ...(failed ? { error: sentence() } : {}), ...(parentItemId ? { parentItemId } : {}) };
};

let seq = 0;
const ev = (item: Item): StreamEvent => ({ seq: ++seq, type: "item.upsert", item });

const session: StreamEvent[] = [];
const topLevel: { item: Item; children: Item[] }[] = [];
let count = 0;
const push = (item: Item, children: Item[] = []) => {
  topLevel.push({ item, children });
  count += 1 + children.length;
  if (item.kind === "tool_call" && rnd() < 0.2) session.push(ev({ ...item, status: "running", detail: { ...item.detail, ...(item.detail.type === "shell" ? { output: undefined, exitCode: undefined } : {}) } as ToolDetail }));
  session.push(ev(item));
  for (const c of children) session.push(ev(c));
};

while (count < N_ITEMS) {
  // One turn: a user message, then work.
  push({ kind: "user_message", id: newId("user"), text: markdown(int(1, 3)) });
  const steps = int(3, 14);
  for (let i = 0; i < steps && count < N_ITEMS; i++) {
    const r = rnd();
    if (r < 0.15) push({ kind: "reasoning", id: newId("reason"), text: times(int(1, 4), paragraph).join("\n\n") });
    else if (r < 0.75) push(toolCall());
    else if (r < 0.82) push({ kind: "todo", id: newId("todo"), entries: times(int(3, 9), (k) => ({ text: sentence().slice(0, 70), status: k < 2 ? "completed" : k === 2 ? "in_progress" : "pending" })) });
    else if (r < 0.86) { const id = newId("sub"); push({ kind: "subagent", id, title: "Subagent: " + sentence().slice(0, 50), status: "completed" }, times(int(2, 8), () => toolCall(id))); }
    else if (r < 0.865) push({ kind: "compaction", id: newId("compact"), status: "completed" });
    else push({ kind: "assistant_message", id: newId("asst"), text: markdown(int(1, 4)) });
  }
  if (count < N_ITEMS) push({ kind: "assistant_message", id: newId("asst"), text: markdown(int(2, 8)) });
}

// The snapshot: the last 50 top-level items, with children.
const tail = topLevel.slice(-50).flatMap((t) => [t.item, ...t.children]).map((item, i): StreamEvent => ({ seq: seq - 50 + i, type: "item.upsert", item }));

// The live part.
const live: StreamEvent[] = [];
for (let i = 0; i < 50; i++) {
  const t = toolCall();
  t.status = "completed";
  const running = { ...t, status: "running" as const, detail: (t.detail.type === "shell" ? { ...t.detail, output: undefined, exitCode: undefined } : t.detail) as ToolDetail };
  live.push(ev(running), ev(t));
}
const liveId = newId("asst_live");
const finalText = markdown(14) + "\n\nEND-OF-LIVE-MESSAGE " + SEED;
for (let f = 1; f <= 300; f++) live.push({ type: "draft", itemId: liveId, kind: "assistant_message", text: finalText.slice(0, Math.ceil((finalText.length * f) / 300)) });
live.push(ev({ kind: "assistant_message", id: liveId, text: finalText }));

mkdirSync(OUT, { recursive: true });
const jl = (xs: unknown[]) => xs.map((x) => JSON.stringify(x)).join("\n") + "\n";
writeFileSync(join(OUT, "session.jsonl"), jl(session));
writeFileSync(join(OUT, "tail.jsonl"), jl(tail));
writeFileSync(join(OUT, "live.jsonl"), jl(live));
writeFileSync(join(OUT, "live-final.txt"), finalText);
const kinds: Record<string, number> = {};
for (const t of topLevel) for (const it of [t.item, ...t.children]) { const k = it.kind === "tool_call" ? "tool_call." + it.detail.type : it.kind; kinds[k] = (kinds[k] ?? 0) + 1; }
console.log(JSON.stringify({ seed: SEED, items: count, topLevel: topLevel.length, events: session.length, liveEvents: live.length, liveFinalChars: finalText.length, kinds }, null, 1));
