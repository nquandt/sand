import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nameFromFolder } from "../src/cli/main.ts";

const home = mkdtempSync(join(tmpdir(), "sand-cli-new-"));
const mainPath = join(import.meta.dir, "..", "src", "cli", "main.ts");

afterAll(() => rmSync(home, { recursive: true, force: true }));

async function sand(...args: string[]) {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: {
      ...process.env,
      SAND_HOME: home,
      SAND_BACKEND: "fake",
      SAND_AZURE_SUBSCRIPTION: "",
      SAND_AZURE_RESOURCE_GROUP: "",
      SAND_AZURE_GROUP: "",
      SAND_AZURE_REGION: "",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

const names = async () => (JSON.parse((await sand("list", "--json")).stdout) as { name: string }[]).map((record) => record.name);

test("a sandbox name from a folder", () => {
  expect(nameFromFolder("/home/me/My_Repo.git")).toBe("my-repo-git");
  expect(nameFromFolder("/src/123-api")).toBe("api");
  expect(nameFromFolder("/x/" + "a".repeat(60))).toHaveLength(40);
  expect(() => nameFromFolder(undefined)).toThrow("--new needs a sandbox name");
  expect(() => nameFromFolder("/x/___")).toThrow("no sandbox name");
});

test("sand agent with no such sandbox and no terminal: an error that names --new, and no sandbox", async () => {
  const result = await sand("agent", "missing");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('sand: not_found: there is no sandbox "missing"');
  expect(result.stderr).toContain("sand agent missing --new");
  expect(await names()).not.toContain("missing");
});

test("options that make a sandbox need --new; --new does not take --json", async () => {
  const from = await sand("agent", "demo", "--from", ".");
  expect(from.exitCode).toBe(2);
  expect(from.stderr).toContain("add --new");
  const json = await sand("code", "demo", "--new", "--json");
  expect(json.exitCode).toBe(2);
  expect(json.stderr).toContain("--new does not take --json");
  expect(await names()).not.toContain("demo");
});

test("the removed --identity option is rejected by sandbox creation commands", async () => {
  const created = await sand("new", "ident", "--identity", "agent-demo");
  expect(created.exitCode).toBe(2);
  expect(created.stderr).toContain("--identity");
  const agent = await sand("agent", "ident", "--new", "--identity", "agent-demo");
  expect(agent.exitCode).toBe(2);
  expect(agent.stderr).toContain("--identity");
  expect(await names()).not.toContain("ident");
});

test("sand code --new makes the sandbox, then continues with it; a second --new opens the same sandbox", async () => {
  await sand("code", "work", "--new", "--no-open", "--env", "A=1");
  expect(await names()).toContain("work");
  expect((await sand("exec", "work", "--", "printenv", "A")).stdout).toBe("1\n");
  const again = await sand("code", "work", "--new", "--no-open");
  expect(again.stderr).toContain('the sandbox "work" exists; sand opens it');
  expect((await names()).filter((name) => name === "work")).toHaveLength(1);
}, 60_000);

test("sand agent --new takes the name of the --from folder; a failed copy removes the new sandbox", async () => {
  const folder = join(home, "Orders-API");
  mkdirSync(folder);
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", folder, ...args], { stdout: "ignore", stderr: "ignore" }).exitCode;
  expect(git("init", "-q", "-b", "main")).toBe(0);
  expect(git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "first")).toBe(0);
  const made = await sand("agent", "--new", "--from", folder);
  // The fake backend cannot copy a workspace: the copy fails after the create, and sand removes the new sandbox
  // (no half-made sandbox with no token).
  expect(made.exitCode).not.toBe(0);
  expect(made.stderr).toContain("the workspace copy failed");
  expect(made.stderr).toContain('sand removed the new sandbox "orders-api"; run the same "sand new" again');
  expect(await names()).not.toContain("orders-api");
}, 60_000);
