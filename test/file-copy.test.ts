import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { egressOpen, fileApiCopy, localTarget, packLocal, readTar, unpackLocal, type CopyEngine } from "../src/client/file-copy.ts";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

const root = mkdtempSync(join(tmpdir(), "sand-file-copy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;
const fresh = (name: string) => {
  const dir = join(root, `${name}-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const LONG = `${"d".repeat(70)}/${"e".repeat(70)}`;

/** A folder with a file, an empty folder, a deep path (longer than 100 bytes) and a name that is not ASCII. */
function sampleTree(): string {
  const dir = join(fresh("tree"), "data");
  mkdirSync(join(dir, "empty"), { recursive: true });
  mkdirSync(join(dir, LONG), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "hello\n");
  writeFileSync(join(dir, LONG, "deep.txt"), "deep\n");
  writeFileSync(join(dir, "größe.bin"), new Uint8Array(70_000).map((_, i) => i % 251));
  return dir;
}

function listing(dir: string, prefix = ""): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? [`${prefix}${name}/`, ...listing(path, `${prefix}${name}/`)] : [`${prefix}${name}`];
    });
}

describe("the archive of sand cp through the file API", () => {
  test("a folder: pack, then unpack next to the target and one rename; the stage folder goes", () => {
    const source = sampleTree();
    const packed = packLocal(source);
    expect(packed).toMatchObject({ name: "data", kind: "dir", skipped: 0 });
    expect(packed.entries).toBe(7);
    const dest = fresh("dest");
    const target = localTarget(dest, "data", "dir");
    expect(target).toBe(join(dest, "data"));
    expect(unpackLocal(packed.archive, "data", "dir", target)).toEqual({ entries: 7, skipped: 0 });
    expect(listing(target)).toEqual(listing(source));
    expect(readFileSync(join(target, LONG, "deep.txt"), "utf8")).toBe("deep\n");
    expect(readFileSync(join(target, "größe.bin"))).toEqual(readFileSync(join(source, "größe.bin")));
    expect(readdirSync(dest)).toEqual(["data"]);
  });

  test("a file: the target is the given path, or the file in a given folder; a file replaces a file", () => {
    const dir = fresh("file");
    writeFileSync(join(dir, "note.txt"), "one");
    const packed = packLocal(join(dir, "note.txt"));
    expect(packed).toMatchObject({ name: "note.txt", kind: "file", entries: 1 });
    const dest = fresh("dest");
    unpackLocal(packed.archive, "note.txt", "file", localTarget(dest, "note.txt", "file"));
    writeFileSync(join(dest, "other.txt"), "old");
    unpackLocal(packed.archive, "note.txt", "file", localTarget(join(dest, "other.txt"), "note.txt", "file"));
    expect(readFileSync(join(dest, "note.txt"), "utf8")).toBe("one");
    expect(readFileSync(join(dest, "other.txt"), "utf8")).toBe("one");
  });

  test("the rules of the target: a folder never replaces a path, nothing replaces a folder, the folder must exist", () => {
    const dest = fresh("rules");
    mkdirSync(join(dest, "data"));
    writeFileSync(join(dest, "file"), "x");
    expect(() => localTarget(dest, "data", "file")).toThrow("exists and is a folder");
    expect(() => localTarget(join(dest, "file"), "data", "dir")).toThrow("exists; remove it first");
    expect(() => localTarget(join(dest, "missing", "x"), "x", "file")).toThrow("does not exist");
  });

  test("an archive with an entry outside its top entry, or an unsafe path, writes nothing", () => {
    const evil = (path: string) => {
      const dir = fresh("evil");
      const inner = join(dir, "x");
      writeFileSync(inner, "x");
      // A tar of one file, renamed: the header name is the given path.
      const packed = packLocal(inner);
      const entries = readTar(packed.archive);
      expect(entries).toHaveLength(1);
      const text = new TextEncoder().encode(path.padEnd(100, "\0"));
      const archive = new Uint8Array(packed.archive);
      archive.set(text.subarray(0, 100), 0);
      // The checksum again.
      archive.fill(0x20, 148, 156);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += archive[i]!;
      archive.set(new TextEncoder().encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
      return archive;
    };
    const dest = fresh("evil-dest");
    expect(() => unpackLocal(evil("../x"), "x", "file", join(dest, "x"))).toThrow("unsafe path");
    expect(() => unpackLocal(evil("/etc/x"), "x", "file", join(dest, "x"))).toThrow();
    expect(() => unpackLocal(evil("y"), "x", "file", join(dest, "x"))).toThrow('outside "x"');
    expect(readdirSync(dest)).toEqual([]);
  });

  test("an archive that is cut short is an error, and the target does not change", () => {
    const packed = packLocal(sampleTree());
    const dest = fresh("cut");
    expect(() => unpackLocal(packed.archive.subarray(0, 50_000), "data", "dir", join(dest, "data"))).toThrow("not complete");
    expect(readdirSync(dest)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a link: a copy to this computer does not write it; the pack keeps it as a link", () => {
    const source = sampleTree();
    symlinkSync("a.txt", join(source, "link"));
    const packed = packLocal(source);
    expect(readTar(packed.archive).find((entry) => entry.path === "data/link")).toMatchObject({ type: "symlink", link: "a.txt" });
    const dest = fresh("links");
    expect(unpackLocal(packed.archive, "data", "dir", join(dest, "data")).skipped).toBe(1);
    expect(existsSync(join(dest, "data", "link"))).toBe(false);
  });

  test("the system tar reads the archive (the sandbox unpacks it with GNU tar)", async () => {
    const packed = packLocal(sampleTree());
    const dir = fresh("system-tar");
    writeFileSync(join(dir, "a.tar"), packed.archive);
    const child = Bun.spawnSync(["tar", "-xf", "a.tar"], { cwd: dir, stderr: "pipe" });
    expect(new TextDecoder().decode(child.stderr)).toBe("");
    expect(readFileSync(join(dir, "data", LONG, "deep.txt"), "utf8")).toBe("deep\n");
    expect(readFileSync(join(dir, "data", "größe.bin")).length).toBe(70_000);
  });

  test("egressOpen: only an open egress (or none) uses sand-link", () => {
    expect(egressOpen({ spec: {} })).toBe(true);
    expect(egressOpen({ spec: { egress: { mode: "open", allowHosts: [] } } })).toBe(true);
    expect(egressOpen({ spec: { egress: { mode: "deny", allowHosts: [] } } })).toBe(false);
    expect(egressOpen({ spec: { egress: { mode: "allow-list", allowHosts: ["example.com"] } } })).toBe(false);
  });
});

/**
 * The scripts in the sandbox run here with sh and GNU tar (Linux, as in the sandbox). The engine maps the paths of the
 * sandbox below a folder: "/tmp/x" is "<box>/tmp/x".
 */
describe.skipIf(process.platform === "win32")("sand cp through the file API, with the scripts of the sandbox", () => {
  const box = mkdtempSync(join(tmpdir(), "sand-file-copy-box-"));
  afterAll(() => rmSync(box, { recursive: true, force: true }));
  mkdirSync(join(box, "tmp"), { recursive: true });
  mkdirSync(join(box, "workspace"), { recursive: true });
  const inBox = (path: string) => join(box, path);
  const outOfBox = (text: string) => text.replaceAll(box, "");
  const calls: string[] = [];
  const engine: CopyEngine = {
    async putFile(_name, path, data) {
      calls.push(`put ${path}`);
      writeFileSync(inBox(path), data, { mode: 0o600 });
    },
    async getFile(_name, path) {
      calls.push(`get ${path}`);
      return new Uint8Array(readFileSync(inBox(path)));
    },
    async exec(_name, request) {
      // The scripts take absolute paths of the sandbox: give them the paths in the box, and the output back.
      const args = request.argv.map((arg, index) => (index >= 4 && arg.startsWith("/") ? inBox(arg) : arg));
      if (args[0] === "rm") args.splice(3, 1, inBox(request.argv[3]!));
      const script = request.argv[2]!.replaceAll("/tmp/.sand-cp-", `${inBox("/tmp")}/.sand-cp-`);
      if (args[0] === "sh") args[2] = script;
      const child = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe" });
      return { exitCode: child.exitCode ?? 1, stdout: new TextEncoder().encode(outOfBox(child.stdout.toString())), stderr: new TextEncoder().encode(outOfBox(child.stderr.toString())) };
    },
  };
  const copy = fileApiCopy(engine, "box");

  test("put a folder and a file; a second put of the folder is refused; get them back", async () => {
    const source = sampleTree();
    symlinkSync("a.txt", join(source, "link"));
    const put = await copy.put(source, "/workspace");
    expect(put).toMatchObject({ kind: "dir", path: "/workspace/data", entries: 8, skipped: 0 });
    // A copy to the sandbox keeps links as links.
    expect(lstatSync(inBox("/workspace/data/link")).isSymbolicLink()).toBe(true);
    expect(readFileSync(inBox(`/workspace/data/${LONG}/deep.txt`), "utf8")).toBe("deep\n");
    await expect(copy.put(source, "/workspace")).rejects.toThrow("/workspace/data exists and is a folder");
    await expect(copy.put(source, "/missing/x")).rejects.toThrow("the folder /missing does not exist");
    expect((await copy.put(join(source, "a.txt"), "/workspace/renamed.txt")).path).toBe("/workspace/renamed.txt");
    // The archives and the stage folders are gone.
    expect(readdirSync(inBox("/tmp"))).toEqual([]);
    expect(readdirSync(inBox("/workspace")).sort()).toEqual(["data", "renamed.txt"]);

    const back = fresh("back");
    const got = await copy.get("/workspace/data", back);
    expect(got).toMatchObject({ kind: "dir", path: join(back, "data"), skipped: 1 });
    expect(listing(join(back, "data"))).toEqual(listing(source).filter((path) => path !== "link"));
    const file = await copy.get("/workspace/renamed.txt", join(back, "x.txt"));
    expect(file).toMatchObject({ kind: "file", path: join(back, "x.txt") });
    expect(readFileSync(join(back, "x.txt"), "utf8")).toBe("hello\n");
    await expect(copy.get("/workspace/nothing", back)).rejects.toThrow("cannot read /workspace/nothing");
    await expect(copy.get("relative", back)).rejects.toThrow("must be absolute");
    expect(readdirSync(inBox("/tmp"))).toEqual([]);
  });
});
