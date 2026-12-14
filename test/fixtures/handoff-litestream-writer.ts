/**
 * A writer in its own process, for test/handoff-litestream.test.ts: it becomes the writer with the real `BlobLock` and
 * `LitestreamReplica`, writes the rows of argv, prints "written <epoch>", and waits until the test kills its process
 * group (SIGKILL: no gate, no last sync, no record, no release).
 *
 * With the variable HANDOFF_STOP_ON_SIGTERM=1 it stops as src/control/serve.ts does: at SIGTERM it writes the row
 * "after-signal" (a write between the signal and the write gate), prints "signalled", waits for a line on its standard
 * input (the test sends it when it saw what it waits for), then closes the handoff and ends with the exit code 0.
 *
 *   bun test/fixtures/handoff-litestream-writer.ts <endpoint> <blob path> <database file> <row>...
 */
import { Database } from "bun:sqlite";
import { BlobLock, LitestreamReplica } from "@sand/handoff/azure.ts";
import { Handoff } from "@sand/handoff/handoff.ts";

const [endpoint, path, file, ...values] = process.argv.slice(2);
const options = { account: "devstoreaccount1", container: "sqlite", path: path!, endpoint, syncInterval: "1s" };
const handoff = new Handoff<Database>({
  lock: new BlobLock(options),
  replica: new LitestreamReplica(options),
  path: file!,
  openWriter: (at) => {
    const db = new Database(at);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
    return db;
  },
  leaseSeconds: 15,
  renewMs: 5_000,
  retryMs: 200,
  holdMs: 600_000,
  checkMs: 1_000_000,
  log: (message) => console.error(`child: ${message}`),
});
await handoff.start();
const db = await handoff.write();
for (const v of values) db.query("INSERT INTO t VALUES (?)").run(v);
if (process.env.HANDOFF_STOP_ON_SIGTERM === "1") {
  process.once("SIGTERM", async () => {
    db.query("INSERT INTO t VALUES ('after-signal')").run();
    console.log("signalled");
    for await (const _ of console) break;
    await handoff.close();
    process.exit(0);
  });
}
console.log(`written ${handoff.epoch}`);
await new Promise(() => {});
