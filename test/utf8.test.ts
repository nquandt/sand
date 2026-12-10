import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Every tracked text file is valid UTF-8. A stray Windows-1252 byte (for example 0x85, an ellipsis) broke `vite build` in 0.9.3. */
const root = join(import.meta.dir, "..");
const BINARY = /\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|wasm|node|so|dll|exe|mp4|mov|webm|bin|lockb)$/i;

test("tracked text files are valid UTF-8", () => {
  const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root });
  expect(listed.exitCode).toBe(0);
  const files = listed.stdout.toString().split("\0").filter(Boolean);
  expect(files.length).toBeGreaterThan(0);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const bad: string[] = [];
  for (const file of files) {
    if (BINARY.test(file)) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(root, file));
    } catch {
      continue; // listed but absent in this checkout
    }
    if (bytes.includes(0)) continue; // binary
    try {
      decoder.decode(bytes);
    } catch {
      bad.push(file);
    }
  }
  expect(bad).toEqual([]);
});
