// Print a count of each message kind in a recording. Usage: bun summarize.ts <recording.jsonl>
import { readFileSync } from "node:fs";

const counts = new Map<string, number>();
for (const line of readFileSync(process.argv[2]!, "utf8").split("\n")) {
  if (!line.trim()) continue;
  const r = JSON.parse(line);
  const m = r.msg ?? {};
  let k: string;
  if (r.dir === "note" || r.dir === "stderr") k = r.dir;
  else if (m.jsonrpc) k = m.method ? `${m.method}${m.params?.update?.sessionUpdate ? `:${m.params.update.sessionUpdate}` : ""}` : m.error ? "rpc-error" : "rpc-result";
  else k = `${m.type}${m.method ? `:${m.method}` : ""}${m.type === "message_update" ? `:${m.assistantMessageEvent?.type}` : ""}${m.command ? `:${m.command}` : ""}`;
  k = `${r.dir} p${r.proc} ${k}`;
  counts.set(k, (counts.get(k) ?? 0) + 1);
}
for (const [k, n] of [...counts].sort()) console.log(String(n).padStart(5), k);
