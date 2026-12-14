import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LitestreamReplica } from "@sand/handoff/azure.ts";

/**
 * The last sync of `LitestreamReplica` (docs/control-plane.md, "The last sync"), with a fake `litestream` program (a
 * shell script). Litestream 0.5.18 ends with no sync and the exit code 0 when it gets SIGTERM before its first check
 * of the database (test/handoff-litestream.test.ts found it), thus the last sync is `litestream sync -wait` and its
 * positions. The fake replicate process waits for SIGTERM; the fake sync answers as the variable FAKE_SYNC says.
 * The tests wait for the promises of the library, not for time. Linux and macOS only (a shell script).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FAKE = `#!/bin/sh
dir=$(dirname "$0")
echo "$*" >> "$dir/calls"
case "$1" in
  replicate)
    trap 'exit 0' TERM
    while true; do sleep 1 & wait $!; done ;;
  sync)
    echo x >> "$dir/syncs"
    n=$(wc -l < "$dir/syncs")
    mode=$(cat "$dir/mode")
    case "$mode" in
      starting) if [ "$n" -lt 2 ]; then echo "failed to connect to control socket: no such file" >&2; exit 1; fi
                echo '{"db_path":"x","txid":7,"replica_txid":7,"duration_ms":1}' ;;
      ok) echo '{"db_path":"x","txid":5,"replica_txid":5,"duration_ms":1}' ;;
      behind) echo '{"db_path":"x","txid":5,"replica_txid":3,"duration_ms":1}' ;;
      fail) echo "sync failed: replica sync: dial tcp: connection refused" >&2; exit 1 ;;
    esac ;;
esac
`;

function setup(mode: string): { replica: LitestreamReplica; path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "sand-litestream-fake-"));
  dirs.push(dir);
  const bin = join(dir, "litestream");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "mode"), mode);
  const replica = new LitestreamReplica({ account: "a", container: "c", path: "p", endpoint: "http://127.0.0.1:1/a", litestream: bin });
  return { replica, path: join(dir, "db.sqlite"), dir };
}

/** A restore (it writes the config; the fake restore does nothing), then the replicate process. */
async function start(mode: string) {
  const fake = setup(mode);
  await fake.replica.restore(fake.path);
  const replication = fake.replica.replicate(fake.path);
  return { ...fake, replication };
}

const calls = (dir: string) => readFileSync(join(dir, "calls"), "utf8").trim().split("\n");

test.skipIf(process.platform === "win32")("the config enables the control socket next to the database", async () => {
  const { dir, replication } = await start("ok");
  const config = readFileSync(join(dir, "litestream.yml"), "utf8");
  expect(config).toContain("socket:\n  enabled: true\n");
  expect(config).toContain(`path: ${join(dir, "litestream.sock")}`);
  await replication.stop();
});

test.skipIf(process.platform === "win32")("a good last sync: sync -wait, then SIGTERM", async () => {
  const { dir, path, replication } = await start("ok");
  await replication.stop();
  const sync = calls(dir).filter((line) => line.startsWith("sync"));
  expect(sync).toEqual([`sync -wait -json -timeout 20 -socket ${join(dir, "litestream.sock")} ${path}`]);
});

test.skipIf(process.platform === "win32")("a stop while Litestream starts: the sync is tried again until the socket answers", async () => {
  const { dir, replication } = await start("starting");
  await replication.stop();
  expect(calls(dir).filter((line) => line.startsWith("sync")).length).toBe(2);
});

test.skipIf(process.platform === "win32")("a blob store that is behind the local position fails the last sync", async () => {
  const { replication } = await start("behind");
  await expect(replication.stop()).rejects.toThrow('local txid 5, in the blob store 3 ("litestream replicate" then stopped with the exit code 0)');
});

test.skipIf(process.platform === "win32")("a sync error fails the last sync, with the error of Litestream", async () => {
  const { replication } = await start("fail");
  await expect(replication.stop()).rejects.toThrow("connection refused");
  expect(await replication.exited).toBe(0);
});
