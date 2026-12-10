import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REAL_PROCESSES_TIMEOUT } from "./real-processes.ts";

// Real `git` and `sand` processes: the limit and its measurements are in real-processes.ts.
setDefaultTimeout(REAL_PROCESSES_TIMEOUT);

const home = mkdtempSync(join(tmpdir(), "sand-cli-mcp-"));
const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");
afterAll(() => rmSync(home, { recursive: true, force: true }));

async function sand(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: { ...process.env, SAND_HOME: home, SAND_BACKEND: "fake", SAND_AZURE_SUBSCRIPTION: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

test("sand new uses the default profile and --mcp, keeps secrets out of the record, and sand mcp lists the servers", async () => {
  expect((await sand(["profile", "mcp", "add", "dev", "tool", '{"command":"my-tool","args":["--x"]}'])).exitCode).toBe(0);
  expect((await sand(["profile", "set", "dev", "env.TZ", "UTC"])).exitCode).toBe(0);
  expect((await sand(["profile", "use", "dev"])).exitCode).toBe(0);
  expect((await sand(["profile"])).stdout).toContain("* dev  mcp: tool");

  const extra = '{"url":"https://api.example.com/mcp","auth":"header","secretHeaders":{"authorization":"API_TOKEN"}}';
  const missing = await sand(["new", "box", "--mcp", `api=${extra}`]);
  expect(missing.exitCode).toBe(2);
  expect(missing.stderr).toContain("API_TOKEN");

  const made = await sand(["new", "box", "--mcp", `api=${extra}`], { API_TOKEN: "Bearer abc123" });
  expect(made.exitCode).toBe(0);
  expect(made.stdout).toContain("profile dev");
  expect(made.stderr).toContain('"api" keeps a secret in the sandbox');

  const omp = JSON.parse((await sand(["exec", "box", "--", "cat", "/state/home/.omp/agent/mcp.json"])).stdout);
  expect(omp.mcpServers).toEqual({
    tool: { command: "my-tool", args: ["--x"] },
    api: { type: "http", url: "https://api.example.com/mcp", headers: { authorization: "Bearer abc123" } },
  });
  expect((await sand(["exec", "box", "--", "cat", "/state/home/.sand/mcp.json"])).stdout).not.toContain("abc123");
  expect((await sand(["exec", "box", "--", "printenv", "TZ"])).stdout).toBe("UTC\n");

  const listed = await sand(["mcp", "box"]);
  expect(listed.exitCode).toBe(0);
  expect(listed.stdout).toContain("tool  command  sandbox  my-tool --x");
  expect(listed.stderr).toContain("API_TOKEN is not set here");
  // The secret stays in the file when the variable is not set at a later write.
  expect((await sand(["exec", "box", "--", "cat", "/state/home/.omp/agent/mcp.json"])).stdout).toContain("Bearer abc123");

  const plain = await sand(["new", "plain", "--no-profile"]);
  expect(plain.exitCode).toBe(0);
  expect(plain.stdout).not.toContain("profile dev");
  expect((await sand(["mcp", "plain"])).stdout).toContain("No MCP servers");
});
