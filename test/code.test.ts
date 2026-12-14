import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareSandboxSsh, rememberHostKey, sandCommand, writeHostConfig } from "../src/client/code.ts";
import { parseCopy } from "../src/cli/main.ts";
import { SandError } from "../src/contract/types.ts";

const home = mkdtempSync(join(tmpdir(), "sand-code-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("sand cp finds the sandbox path in the arguments", () => {
  expect(parseCopy(["file.bin", "demo:/tmp/x"], "linux")).toEqual({ sandbox: "demo", direction: "put", local: resolve("file.bin"), remote: "/tmp/x" });
  expect(parseCopy(["demo:src", "out"], "linux")).toEqual({ sandbox: "demo", direction: "get", local: resolve("out"), remote: "/workspace/src" });
  expect(parseCopy(["demo:", "."], "linux").remote).toBe("/workspace");
  // A drive letter on Windows is a local path.
  expect(parseCopy(["C:\\data\\file.bin", "demo:/tmp"], "win32").direction).toBe("put");
  expect(parseCopy(["demo:/tmp/a", "D:/out"], "win32").direction).toBe("get");
  expect(() => parseCopy(["a.bin", "b.bin"], "linux")).toThrow(/one path in the sandbox/);
  expect(() => parseCopy(["one:/a", "two:/b"], "linux")).toThrow(/one path in the sandbox/);
  expect(() => parseCopy(["only"], "linux")).toThrow(/two paths/);
});

test("the SSH configuration is a file of sand, with strict host key checks", () => {
  const proxy = ["C:\\Program Files\\sand\\sand.exe", "ssh-proxy", "demo", "--sand-home", "C:\\Users\\me\\.sand"];
  const path = writeHostConfig(home, { name: "demo", sandboxId: "sb_1", proxy });
  writeHostConfig(home, { name: "other", sandboxId: "sb_2", proxy: ["sand", "ssh-proxy", "other"] });
  // A second write of the same host replaces its block. The other block stays.
  writeHostConfig(home, { name: "demo", sandboxId: "sb_1", proxy });
  const text = readFileSync(path, "utf8");
  expect(text.match(/^Host sand-demo$/gm)).toHaveLength(1);
  expect(text).toContain("Host sand-other");
  expect(text).toContain("StrictHostKeyChecking yes");
  expect(text).toContain("HostKeyAlias sand-sb_1");
  expect(text).toContain("IdentitiesOnly yes");
  expect(text).toContain("PasswordAuthentication no");
  expect(text).toContain('ProxyCommand "C:/Program Files/sand/sand.exe" ssh-proxy demo --sand-home C:/Users/me/.sand');
  expect(text).not.toMatch(/StrictHostKeyChecking no|UserKnownHostsFile \/dev\/null/);
  expect(() => writeHostConfig(home, { name: "bad name", sandboxId: "x", proxy })).toThrow(SandError);
});

test("the host key of a sandbox is kept for its ID", () => {
  expect(rememberHostKey(home, "sb_1", "ssh-ed25519 AAAAone")).toBe("new");
  expect(rememberHostKey(home, "sb_1", "ssh-ed25519 AAAAone")).toBe("same");
  expect(rememberHostKey(home, "sb_2", "ssh-ed25519 AAAAtwo")).toBe("new");
  expect(rememberHostKey(home, "sb_1", "ssh-ed25519 AAAAnew")).toBe("changed");
  const lines = readFileSync(join(home, "ssh", "known_hosts"), "utf8").trim().split("\n");
  expect(lines.sort()).toEqual(["sand-sb_1 ssh-ed25519 AAAAnew", "sand-sb_2 ssh-ed25519 AAAAtwo"]);
});

test("the SSH preparation gives the key as an argument and reads the host key", async () => {
  const calls: string[][] = [];
  const exec = (exitCode: number, stdout: string) => ({
    async exec(_name: string, command: { argv: string[] }) {
      calls.push(command.argv);
      return { exitCode, stdout: new TextEncoder().encode(stdout), stderr: new Uint8Array() };
    },
  });
  const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample sand";
  expect(await prepareSandboxSsh(exec(0, "ssh-ed25519 AAAAhost sand sandbox host key\n"), "demo", key)).toBe("ssh-ed25519 AAAAhost");
  expect(calls[0]!.at(-1)).toBe(key);
  await expect(prepareSandboxSsh(exec(7, ""), "demo", key)).rejects.toThrow(/recipe 5/);
  await expect(prepareSandboxSsh(exec(0, "ssh-rsa AAAA"), "demo", key)).rejects.toThrow(/no valid host key/);
  await expect(prepareSandboxSsh(exec(0, ""), "demo", "ssh-ed25519 AAAA\nevil")).rejects.toThrow(/not valid/);
});

test("the ProxyCommand runs the same sand program", () => {
  expect(sandCommand(true, "/bin/sand", "/x/main.ts")).toEqual(["/bin/sand"]);
  expect(sandCommand(false, "/bin/bun", "/x/main.ts")).toEqual(["/bin/bun", "/x/main.ts"]);
});

// ---- the CLI with a stopped sandbox: no silent start

const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");
const cliHome = mkdtempSync(join(tmpdir(), "sand-cli-code-"));
afterAll(() => rmSync(cliHome, { recursive: true, force: true }));

async function sand(...args: string[]) {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: { ...process.env, SAND_HOME: cliHome, SAND_BACKEND: "fake", SAND_AZURE_SUBSCRIPTION: "", SAND_AZURE_RESOURCE_GROUP: "", SAND_AZURE_GROUP: "", SAND_AZURE_REGION: "" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

const state = async () => (JSON.parse((await sand("show", "box")).stdout) as { state: string }).state;

test("pull, cp, code and ssh-proxy need a sandbox that runs, and start it only with --start", async () => {
  expect((await sand("new", "box")).exitCode).toBe(0);
  expect((await sand("stop", "box")).exitCode).toBe(0);
  for (const args of [["pull", "box", "--into", "."], ["cp", "box:/tmp/x", "."], ["code", "box", "--no-open"], ["ssh-proxy", "box"]]) {
    const result = await sand(...args);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("bad_state");
    expect(result.stdout).toBe("");
    expect(await state()).toBe("stopped");
  }
  expect((await sand("cp", "box:/tmp/x", ".")).stderr).toContain('Run "sand start box", or add --start');
  // --start starts the sandbox, then the copy goes on: with no connection program, through the file API of the
  // backend (the fake backend runs no copy script).
  const started = await sand("cp", "box:/tmp/x", ".", "--start");
  expect(started.stderr).toContain('Starting "box" (--start)');
  expect(started.stderr).toContain("the copy failed: fake sh");
  expect(await state()).toBe("running");
  expect((await sand("delete", "box")).exitCode).toBe(0);
}, 60_000);
