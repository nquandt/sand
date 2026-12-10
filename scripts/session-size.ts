/**
 * The size of the SQLite session store after one session of 1,000 tool calls, with and without the text index
 * (docs/ui-plan.md, phase 1, "Done"). Run: bun scripts/session-size.ts [output bytes of each tool call]
 *
 * Each tool call is two events (running, then completed with the output). Each tenth call also has an answer of
 * the agent of about 600 characters. The file is in a temporary folder that the script removes.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { openDatabase } from "../src/control/store.ts";

const CALLS = 1000;
const outputBytes = Number(process.argv[2] ?? 2000);
const folder = mkdtempSync(join(tmpdir(), "sand-size-"));
const path = join(folder, "sand.db");
const db = openDatabase(path);
const store = await sqliteSessionStore({ read: () => db, write: async () => db });

const words = "the parser reads each token and the test checks the result of the build with bun and git".split(" ");
const text = (bytes: number, seed: number) => {
  let out = "";
  for (let i = seed; out.length < bytes; i++) out += `${words[(i * 7) % words.length]}${i % 13 === 0 ? "\n" : " "}`;
  return out.slice(0, bytes);
};

const session = await store.createSession({ ownerUserId: "u1", tenantId: "t1", title: "size", harness: "omp", backend: "docker", mode: "chat", source: "bridge", status: "idle" });
await store.append(session.id, [{ type: "turn.started", actor: "bridge", data: { turnId: "t1", origin: "prompt" } }]);
for (let i = 0; i < CALLS; i++) {
  const base = { kind: "tool_call", id: `c${i}`, name: "bash" };
  await store.append(session.id, [
    { type: "item.upsert", actor: "bridge", itemId: `c${i}`, data: { item: { ...base, status: "running", detail: { type: "shell", command: `bun test file-${i}.test.ts` } } } },
    { type: "item.upsert", actor: "bridge", itemId: `c${i}`, data: { item: { ...base, status: "completed", detail: { type: "shell", command: `bun test file-${i}.test.ts`, output: text(outputBytes, i), exitCode: 0 } } } },
  ]);
  if (i % 10 === 9) {
    await store.append(session.id, [{ type: "item.upsert", actor: "bridge", itemId: `a${i}`, data: { item: { kind: "assistant_message", id: `a${i}`, text: text(600, i * 3) } } }]);
  }
}
await store.append(session.id, [{ type: "turn.completed", actor: "bridge", data: { turnId: "t1", stopReason: "end" } }]);

const size = () => {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.exec("VACUUM;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  return statSync(path).size;
};
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;
const events = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
const withIndex = size();
db.exec("DELETE FROM item_text;");
const withoutIndex = size();
console.log(`${CALLS} tool calls, ${outputBytes} bytes of output each, ${events} events`);
console.log(`with the text index:    ${mb(withIndex)}`);
console.log(`without the text index: ${mb(withoutIndex)}`);
db.close();
rmSync(folder, { recursive: true, force: true });
