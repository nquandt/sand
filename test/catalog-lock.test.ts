import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

// A real `bun` process opens the catalog: the limit and its measurements are in real-processes.ts.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

const dir = mkdtempSync(join(tmpdir(), "sand-catalog-lock-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const catalogModule = join(import.meta.dir, "..", "src", "engine", "catalog.ts");

test("a catalog that another sand process holds is opened after a wait, not refused with database is locked", async () => {
  const path = join(dir, "catalog.db");
  // The other process: an exclusive lock on a new catalog, as a `sand` process holds while it makes the catalog (and
  // keeps when its disk sync is slow, also after a kill).
  const holder = new Database(path, { create: true });
  holder.exec("BEGIN EXCLUSIVE");
  holder.exec("CREATE TABLE held (x)");
  const opener = Bun.spawn(
    [process.execPath, "-e", `import { Catalog } from ${JSON.stringify(catalogModule)};
console.log("opening");
new Catalog(${JSON.stringify(path)}).close();
console.log("opened");`],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  // The lock ends only when the opener has started to open the catalog.
  const reader = opener.stdout.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (!out.includes("opening\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  holder.exec("COMMIT");
  holder.close();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  const stderr = await new Response(opener.stderr).text();
  expect(stderr).not.toContain("database is locked");
  expect(await opener.exited).toBe(0);
  expect(out).toBe("opening\nopened\n");
});
