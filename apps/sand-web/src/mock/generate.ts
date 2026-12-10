// A long synthetic transcript, from spikes/web-stack/gen/generate.ts (a shorter copy that returns items).
// It tests the virtual list with thousands of rows.
import type { Item, ToolDetail } from "@sand/client-core/types.ts";

export function generateLong(prefix: string, nItems = 3000, seed = 7): Item[] {
  let s = seed >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
  const times = <T,>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));

  const WORDS = ("the a control plane sandbox bridge session stream event cursor token request reducer store " +
    "item transcript harness adapter prompt queue turn checkpoint commit branch repository test build error " +
    "value function type schema route handler client server retry timeout config file path change result " +
    "we it this that is are was can should must will then when because so and or with from to for in on of").split(" ");
  const IDENTS = ["applyEvent", "SessionStore", "parseFrame", "sessionId", "lastSeq", "bridgeToken", "handleResync",
    "commandReceipts", "createSandbox", "readStream", "upsertItem", "toolDetail", "draftText", "followBottom"];
  const PATHS = ["src/control/server.ts", "src/control/sessions.ts", "src/bridge/main.ts", "src/bridge/adapter/omp.ts",
    "src/cli/main.ts", "src/harness/registry.ts", "test/control/sessions.test.ts", "packages/contracts/src/stream.ts",
    "packages/client-runtime/src/reducer.ts", "infra/main.bicep", "docs/turns.md"];

  const sentence = () => {
    const w = times(int(6, 20), () => pick(WORDS));
    if (rnd() < 0.3) w[int(0, w.length - 1)] = "`" + pick(IDENTS) + "`";
    const t = w.join(" ");
    return t[0]!.toUpperCase() + t.slice(1) + ".";
  };
  const paragraph = () => times(int(1, 4), sentence).join(" ");
  const tsLine = () => pick([
    `const ${pick(IDENTS)} = await ${pick(IDENTS)}(${pick(IDENTS)}, { seq: ${int(1, 9999)} });`,
    `if (!${pick(IDENTS)}) throw new Error("${pick(WORDS)} missing");`,
    `for (const e of events) ${pick(IDENTS)}.apply(e);`,
    `return { ok: true, value: ${pick(IDENTS)} };`,
  ]);
  const markdown = (blocks: number) => times(blocks, () => {
    const r = rnd();
    if (r < 0.55) return paragraph();
    if (r < 0.75) return times(int(2, 5), () => "- " + sentence()).join("\n");
    return "```ts\n" + times(int(3, 12), tsLine).join("\n") + "\n```";
  }).join("\n\n");
  const shellOut = (n: number) => times(n, () => rnd() < 0.08
    ? `(fail) ${pick(IDENTS)} > ${sentence()} [${int(1, 900)}.${int(10, 99)}ms]`
    : `(pass) ${pick(IDENTS)} > ${pick(WORDS)} ${pick(WORDS)} [${int(0, 90)}.${int(10, 99)}ms]`).join("\n");
  const diff = (path: string) => [`--- a/${path}`, `+++ b/${path}`, `@@ -${int(1, 80)},6 +${int(1, 80)},8 @@`,
    ...times(3, () => " " + tsLine()), ...times(int(1, 4), () => "-" + tsLine()), ...times(int(1, 6), () => "+" + tsLine())].join("\n");

  let n = 0;
  const nid = (k: string) => `${prefix}_${k}_${(++n).toString(36)}`;
  const tool = (parentItemId?: string): Item => {
    const r = rnd();
    let name: string; let detail: ToolDetail;
    if (r < 0.4) { name = "bash"; detail = { type: "shell", command: pick(["bun test", "bun run typecheck", "git log --oneline -n 30", "ls -la src"]), cwd: "/workspace/sand", output: shellOut(int(4, 60)), exitCode: rnd() < 0.1 ? 1 : 0 }; }
    else if (r < 0.6) { name = "read"; detail = { type: "read", path: pick(PATHS) }; }
    else if (r < 0.75) { const p = pick(PATHS); name = "edit"; detail = { type: "edit", path: p, diff: diff(p) }; }
    else if (r < 0.9) { name = "grep"; detail = { type: "search", query: pick(IDENTS), resultCount: int(0, 40) }; }
    else { name = "fetch"; detail = { type: "fetch", url: `https://example.com/docs/${pick(WORDS)}` }; }
    const failed = rnd() < 0.04;
    return { kind: "tool_call", id: nid("tool"), name, status: failed ? "failed" : "completed", detail, ...(failed ? { error: sentence() } : {}), ...(parentItemId ? { parentItemId } : {}) };
  };

  const out: Item[] = [];
  while (out.length < nItems) {
    out.push({ kind: "user_message", id: nid("user"), text: markdown(int(1, 2)) });
    const steps = int(3, 12);
    for (let i = 0; i < steps; i++) {
      const r = rnd();
      if (r < 0.15) out.push({ kind: "reasoning", id: nid("reason"), text: paragraph() });
      else if (r < 0.75) out.push(tool());
      else if (r < 0.82) out.push({ kind: "todo", id: nid("todo"), entries: times(int(3, 7), (k) => ({ text: sentence().slice(0, 70), status: k < 2 ? "completed" : k === 2 ? "in_progress" : "pending" })) });
      else if (r < 0.86) {
        const t = nid("tool"); const sid = nid("sub");
        out.push({ kind: "tool_call", id: t, name: "task", status: "completed", detail: { type: "other", title: "Subagent: " + sentence().slice(0, 40) } });
        out.push({ kind: "subagent", id: sid, agent: "explore", title: sentence().slice(0, 50), parentItemId: t, status: "completed" });
        for (let k = int(2, 6); k > 0; k--) out.push(tool(sid));
      } else if (r < 0.865) out.push({ kind: "compaction", id: nid("compact"), status: "completed" });
      else out.push({ kind: "assistant_message", id: nid("asst"), text: markdown(int(1, 3)) });
    }
    out.push({ kind: "assistant_message", id: nid("asst"), text: markdown(int(1, 5)) });
  }
  return out;
}
