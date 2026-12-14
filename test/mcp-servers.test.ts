import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandError } from "../src/contract/types.ts";
import { CLAUDE_JSON_PATH, OMP_MCP_PATH } from "../src/client/gateway.ts";
import {
  applyToSettings,
  looksLikeSecret,
  mergeLayers,
  missingSecrets,
  parseEntry,
  parseRepositoryFile,
  renderFor,
} from "../src/client/mcp-servers.ts";
import { describeServers, MCP_SELECTION_PATH, MCP_WRITTEN_PATH, syncMcp, writeSelection } from "../src/client/mcp-sync.ts";
import { parseMcpFlags, profileCommand, profileEntries } from "../src/cli/profiles.ts";
import { gatewayCommand } from "../src/cli/gateways.ts";
import { readConfig, selectProfile } from "../src/client/config.ts";

const WITH_SECRETS = { secrets: true, where: "test" };
const NO_SECRETS = { secrets: false, where: "repo" };

test("parseEntry accepts the three kinds and keeps only known fields", () => {
  expect(parseEntry("sb", { gateway: "switchboard" }, NO_SECRETS)).toEqual({ gateway: "switchboard" });
  expect(parseEntry("jira", { gateway: "switchboard", path: "/mcp/jira", harness: ["omp"] }, NO_SECRETS)).toEqual({
    gateway: "switchboard",
    path: "/mcp/jira",
    harness: ["omp"],
  });

  expect(parseEntry("limited", { gateway: "switchboard", tools: ["github__get_me"], enforce: true }, NO_SECRETS)).toEqual({
    gateway: "switchboard",
    tools: ["github__get_me"],
    enforce: true,
  });
  expect(parseEntry("legacy", { gateway: "switchboard", enforce: false }, NO_SECRETS)).toEqual({ gateway: "switchboard" });
  expect(parseEntry("tool", { command: "npx", args: ["-y", "x"], env: { A: "1" }, cwd: "/workspace/a", unattended: false }, NO_SECRETS)).toEqual({
    command: "npx",
    args: ["-y", "x"],
    env: { A: "1" },
    cwd: "/workspace/a",
    unattended: false,
  });
  expect(parseEntry("r", { url: "https://x.example/mcp", auth: "oauth", transport: "sse" }, NO_SECRETS)).toEqual({
    url: "https://x.example/mcp",
    auth: "oauth",
    transport: "sse",
  });
  expect(parseEntry("off", { disabled: true }, NO_SECRETS)).toEqual({ disabled: true });
});

test("parseEntry refuses bad entries with a clear reason", () => {
  const refused = (name: string, value: unknown, options = WITH_SECRETS) => {
    try {
      parseEntry(name, value, options);
    } catch (error) {
      expect(error).toBeInstanceOf(SandError);
      return (error as Error).message;
    }
    throw new Error("not refused");
  };
  expect(refused("Bad_Name", { command: "x" })).toContain("not a server name");
  expect(refused("two", { command: "x", url: "https://a" })).toContain("exactly one");
  expect(refused("none", {})).toContain("exactly one");
  expect(refused("extra", { command: "x", colour: "red" })).toContain("unknown fields: colour");
  expect(refused("p", { gateway: "sb", path: "/../admin" })).toContain('"path"');
  expect(refused("p", { gateway: "sb", path: "mcp" })).toContain('"path"');
  expect(refused("p", { gateway: "sb", path: "/mcp?x=1" })).toContain('"path"');
  expect(refused("u", { url: "ftp://a/b" })).toContain("https://");
  expect(refused("u", { url: "https://me:pw@a/b" })).toContain("no user or password");
  expect(refused("h", { url: "https://a/b", auth: "header" })).toContain("needs \"secretHeaders\"");
  expect(refused("h", { url: "https://a/b", secretHeaders: { authorization: "T" } })).toContain('needs "auth": "header"');
  expect(refused("k", { command: "x", env: { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz0123" } })).toContain("looks like a secret");
  expect(refused("k", { command: "x", secretEnv: ["T"] }, NO_SECRETS)).toContain("not allowed here");
  expect(refused("d", { disabled: true, command: "x" })).toContain("other fields");
  expect(refused("hn", { command: "x", harness: ["vim"] })).toContain("unknown harness");
  expect(refused("e", { gateway: "switchboard", enforce: "yes" })).toContain('"enforce" must be true or false');
});

test("looksLikeSecret finds common token shapes and leaves plain values", () => {
  for (const value of ["ghp_abcdefghijklmnopqrstuvwxyz0123", "sk-ant-abcdefghijklmnop1234", "sbt_abc", "Bearer abcdefghijk", "AKIAABCDEFGHIJKLMNOP"]) {
    expect(looksLikeSecret(value)).toBe(true);
  }
  for (const value of ["https://jira.example", "UTC", "1", "my-project"]) expect(looksLikeSecret(value)).toBe(false);
});

test("mergeLayers: platform wins and cannot be removed; sandbox beats repository; disabled removes weaker entries", () => {
  const result = mergeLayers({
    platform: { switchboard: { gateway: "switchboard" } },
    sandbox: {
      switchboard: { command: "fake" },
      tool: { command: "mine" },
      jira: { disabled: true },
    },
    repositories: [
      { source: "/workspace/a/.sand/mcp.json", entries: { tool: { command: "repo" }, jira: { url: "https://j" }, db: { command: "db-a" } } },
      { source: "/workspace/b/.sand/mcp.json", entries: { db: { command: "db-b" }, switchboard: { disabled: true } } },
    ],
  });
  expect(result.servers.map((server) => [server.name, server.layer])).toEqual([
    ["db", "repository"],
    ["switchboard", "platform"],
    ["tool", "sandbox"],
  ]);
  expect(result.servers.find((server) => server.name === "db")!.entry).toEqual({ command: "db-a" });
  expect(result.servers.find((server) => server.name === "tool")!.entry).toEqual({ command: "mine" });
  expect(result.warnings.join("\n")).toContain('"switchboard" of the sandbox');
  expect(result.warnings.join("\n")).toContain('"db" is in /workspace/a/.sand/mcp.json and /workspace/b/.sand/mcp.json');
  expect(result.warnings.join("\n")).toContain('"tool" of the sandbox (profile or --mcp) replaces the one of the repository');
});

test("renderFor writes gateway URLs only for reachable gateways, filters harnesses, and keeps entries whose secret is missing", () => {
  const servers = mergeLayers({
    platform: { switchboard: { gateway: "switchboard" } },
    sandbox: {
      jira: { gateway: "switchboard", path: "/mcp/jira" },
      other: { gateway: "litellm" },
      gh: { command: "gh-mcp", secretEnv: ["GH_TOKEN"], env: { A: "1" } },
      api: { url: "https://api.example/mcp", auth: "header", secretHeaders: { authorization: "API_KEY" } },
      ompOnly: { command: "x", harness: ["omp"] },
    },
    repositories: [],
  }).servers;
  const gateways = { base: "https://control.test/", relays: ["switchboard"] };
  const omp = renderFor("omp", servers, gateways, { API_KEY: "Bearer k" });
  expect(omp.entries).toEqual({
    switchboard: { type: "http", url: "https://control.test/relay/switchboard/mcp" },
    jira: { type: "http", url: "https://control.test/relay/switchboard/mcp/jira" },
    api: { type: "http", url: "https://api.example/mcp", headers: { authorization: "Bearer k" } },
    ompOnly: { command: "x", args: [] },
  });
  expect(omp.keep).toEqual(["gh"]);
  expect(omp.skipped).toEqual([{ name: "other", reason: 'this sandbox cannot reach the gateway "litellm"' }]);
  const claude = renderFor("claude", servers, { base: null, relays: [] }, { GH_TOKEN: "t", API_KEY: "k" });
  expect(Object.keys(claude.entries).sort()).toEqual(["api", "gh"]);
  expect(claude.entries.gh).toEqual({ command: "gh-mcp", args: [], env: { A: "1", GH_TOKEN: "t" } });
  expect(claude.skipped.map((item) => item.name).sort()).toEqual(["jira", "other", "switchboard"]);
  expect(missingSecrets(servers, {})).toEqual(["API_KEY", "GH_TOKEN"]);
});

test("gateway tools: parse, join across layers, and render as ?load=", () => {
  expect(parseEntry("d", { gateway: "default", tools: ["github__get_me", "github__*", "github__get_me"] }, NO_SECRETS)).toEqual({
    gateway: "default",
    tools: ["github__get_me", "github__*"],
  });
  expect(() => parseEntry("d", { gateway: "default", tools: ["bad name"] }, NO_SECRETS)).toThrow(SandError);
  expect(() => parseEntry("d", { gateway: "default", tools: "x" }, NO_SECRETS)).toThrow(SandError);
  expect(() => parseEntry("d", { url: "https://x.example/mcp", tools: ["a"] }, NO_SECRETS)).toThrow(SandError);
  const result = mergeLayers({
    platform: { default: { gateway: "default" } },
    sandbox: { default: { gateway: "default", tools: ["github__get_me"] }, jira: { gateway: "default", path: "/mcp/jira" } },
    repositories: [
      { source: "/workspace/a/.sand/mcp.json", entries: { default: { gateway: "default", tools: ["github__*issue*", "github__get_me"] } } },
      { source: "/workspace/b/.sand/mcp.json", entries: { jira: { gateway: "other" } } },
    ],
  });
  const byName = Object.fromEntries(result.servers.map((server) => [server.name, server]));
  expect(byName.default).toEqual({ name: "default", entry: { gateway: "default", tools: ["github__get_me", "github__*issue*"] }, layer: "platform" });
  expect(result.warnings.join(" ")).not.toContain('"default"');
  expect(byName.jira?.entry).toEqual({ gateway: "default", path: "/mcp/jira" });
  const omp = renderFor("omp", result.servers, { base: "https://control.test", relays: ["default"] }, {});
  expect(omp.entries.default).toEqual({ type: "http", url: "https://control.test/relay/default/mcp?load=github__get_me,github__*issue*" });
  expect(omp.entries.jira).toEqual({ type: "http", url: "https://control.test/relay/default/mcp/jira" });
});

test("applyToSettings keeps foreign servers and other keys, removes servers that sand wrote before, and refuses non-objects", () => {
  const text = JSON.stringify({ theme: "dark", mcpServers: { mine: { command: "hand" }, old: { command: "sand-old" }, kept: { command: "secret-one" } } });
  const next = JSON.parse(applyToSettings(text, { tool: { command: "t" } }, ["old", "kept"], ["kept"])!);
  expect(next).toEqual({ theme: "dark", mcpServers: { mine: { command: "hand" }, kept: { command: "secret-one" }, tool: { command: "t" } } });
  const once = applyToSettings("", { a: { command: "a" } }, [])!;
  expect(applyToSettings(once, { a: { command: "a" } }, ["a"])).toBe(once);
  expect(applyToSettings("{ broken", {}, [])).toBeNull();
  expect(applyToSettings("[]", {}, [])).toBeNull();
  expect(applyToSettings(JSON.stringify({ mcpServers: [] }), {}, [])).toBeNull();
});

test("parseRepositoryFile refuses secrets and unknown keys", () => {
  expect(parseRepositoryFile(JSON.stringify({ mcpServers: { db: { command: "db" } } }), "f")).toEqual({ db: { command: "db" } });
  expect(() => parseRepositoryFile(JSON.stringify({ mcpServers: { db: { command: "db", secretEnv: ["X"] } } }), "f")).toThrow("not allowed here");
  expect(() => parseRepositoryFile(JSON.stringify({ servers: {} }), "f")).toThrow("unknown keys");
  expect(() => parseRepositoryFile("nope", "f")).toThrow("not correct JSON");
});

function fakeSandbox(initial: Record<string, string> = {}, repositoryFiles: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial).map(([path, text]) => [path, new TextEncoder().encode(text)]));
  const text = (path: string) => (files.has(path) ? new TextDecoder().decode(files.get(path)) : undefined);
  const engine = {
    putFile: async (_name: string, path: string, data: Uint8Array) => void files.set(path, new Uint8Array(data)),
    getFile: async (_name: string, path: string) => {
      const data = files.get(path);
      if (!data) throw new SandError("not_found", `no file ${path}`);
      return data;
    },
    exec: async () => ({
      exitCode: 0,
      stdout: new TextEncoder().encode(Object.entries(repositoryFiles).map(([path, body]) => `\n@@sand-file ${path}\n${body}`).join("")),
      stderr: new Uint8Array(),
    }),
  };
  return { engine, text };
}

test("syncMcp merges the selection, the repositories and the gateways, writes both harness files, and cleans up on the next run", async () => {
  const box = fakeSandbox(
    { [CLAUDE_JSON_PATH]: JSON.stringify({ numStartups: 2, mcpServers: { hand: { command: "hand" } } }) },
    {
      "/workspace/api/.sand/mcp.json": JSON.stringify({ mcpServers: { db: { command: "db" }, oauth: { url: "https://o.example/mcp", auth: "oauth" } } }),
      "/workspace/bad/.sand/mcp.json": "{",
    },
  );
  await writeSelection(box.engine, "one", { tool: { command: "tool", secretEnv: ["TOOL_KEY"] } });
  const result = await syncMcp(box.engine, "one", {
    gateways: { base: "https://control.test", relays: ["switchboard"] },
    env: { TOOL_KEY: "s3cret" },
    unattended: true,
  });
  const omp = JSON.parse(box.text(OMP_MCP_PATH)!);
  expect(Object.keys(omp.mcpServers).sort()).toEqual(["db", "oauth", "switchboard", "tool"]);
  expect(omp.mcpServers.tool.env).toEqual({ TOOL_KEY: "s3cret" });
  const claude = JSON.parse(box.text(CLAUDE_JSON_PATH)!);
  expect(claude.numStartups).toBe(2);
  expect(claude.mcpServers.hand).toEqual({ command: "hand" });
  expect(JSON.parse(box.text(MCP_WRITTEN_PATH)!).omp).toEqual(["db", "oauth", "switchboard", "tool"]);
  expect(box.text(MCP_SELECTION_PATH)).not.toContain("s3cret");
  const warnings = result.warnings.join("\n");
  expect(warnings).toContain("/workspace/bad/.sand/mcp.json is not correct JSON");
  expect(warnings).toContain('"tool" keeps a secret in the sandbox');
  expect(warnings).toContain('"oauth" needs a sign-in in the sandbox; an unattended agent cannot use it');
  expect(describeServers(result).join("\n")).toContain("repository /workspace/api/.sand/mcp.json");

  // The repository file loses a server, and the secret is not in the environment now: the server goes, the secret entry stays.
  const again = fakeSandbox(
    { [OMP_MCP_PATH]: box.text(OMP_MCP_PATH)!, [MCP_WRITTEN_PATH]: box.text(MCP_WRITTEN_PATH)!, [MCP_SELECTION_PATH]: box.text(MCP_SELECTION_PATH)! },
    { "/workspace/api/.sand/mcp.json": JSON.stringify({ mcpServers: { db: { command: "db" } } }) },
  );
  await syncMcp(again.engine, "one", { gateways: { base: null, relays: [] }, env: {} });
  const next = JSON.parse(again.text(OMP_MCP_PATH)!);
  expect(Object.keys(next.mcpServers).sort()).toEqual(["db", "tool"]);
  expect(next.mcpServers.tool.env).toEqual({ TOOL_KEY: "s3cret" });
});

test("syncMcp does not change a harness file that is not a JSON object", async () => {
  const box = fakeSandbox({ [OMP_MCP_PATH]: "{ edited by hand" });
  await writeSelection(box.engine, "one", { tool: { command: "tool" } });
  const result = await syncMcp(box.engine, "one", { gateways: { base: null, relays: [] }, env: {} });
  expect(box.text(OMP_MCP_PATH)).toBe("{ edited by hand");
  expect(result.unreadable).toEqual([OMP_MCP_PATH]);
  expect(JSON.parse(box.text(CLAUDE_JSON_PATH)!).mcpServers.tool).toEqual({ command: "tool", args: [] });
});

const home = mkdtempSync(join(tmpdir(), "sand-profile-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("profiles: add MCP servers, set keys, select the default, and check entries", () => {
  const quiet = { json: false, off: false };
  const log = console.log;
  console.log = () => {};
  try {
    profileCommand(home, ["mcp", "add", "work", "jira", '{"gateway":"switchboard","path":"/mcp/jira"}'], quiet);
    profileCommand(home, ["set", "work", "image", "sand-base"], quiet);
    profileCommand(home, ["set", "work", "env.TZ", "UTC"], quiet);
    profileCommand(home, ["use", "work"], quiet);
    expect(() => profileCommand(home, ["mcp", "add", "work", "bad", '{"command":"x","secretEnv":["lower-case"]}'], quiet)).toThrow("not a variable name");
    expect(() => profileCommand(home, ["set", "work", "colour", "red"], quiet)).toThrow("unknown key");
    expect(() => profileCommand(home, ["use", "nope"], quiet)).toThrow('no profile "nope"');
  } finally {
    console.log = log;
  }
  const config = readConfig(home);
  expect(config.profile).toBe("work");
  expect(config.profiles?.work).toEqual({ mcpServers: { jira: { gateway: "switchboard", path: "/mcp/jira" } }, image: "sand-base", env: { TZ: "UTC" } });
  expect(readFileSync(join(home, "config.json"), "utf8")).toContain('"schema"');
  const selected = selectProfile(config, undefined)!;
  expect(selected.name).toBe("work");
  expect(profileEntries(selected.name, selected.profile.mcpServers)).toEqual({ jira: { gateway: "switchboard", path: "/mcp/jira" } });
  expect(selectProfile(config, false)).toBeNull();
  expect(() => selectProfile(config, "missing")).toThrow('no profile "missing"');
});

test("parseMcpFlags reads name=JSON", () => {
  expect(parseMcpFlags(['tool={"command":"t"}'])).toEqual({ tool: { command: "t" } });
  expect(() => parseMcpFlags(["tool"])).toThrow("<name>=<JSON entry>");
  expect(() => parseMcpFlags(["tool={x"])).toThrow("not correct JSON");
});

test("syncMcp: required catalog entries are platform, optional ones are the weakest layer, and gateways are written only when named", async () => {
  const box = fakeSandbox({}, { "/workspace/a/.sand/mcp.json": JSON.stringify({ mcpServers: { docs: { command: "local-docs" }, corp: { disabled: true } } }) });
  await writeSelection(box.engine, "one", { lite: { gateway: "litellm" }, extra: { disabled: true } });
  const result = await syncMcp(box.engine, "one", {
    gateways: {
      base: "https://control.test",
      relays: ["corp", "litellm", "shared"],
      platform: [],
      catalog: { corp: { gateway: "corp", required: true }, docs: { url: "https://docs.example/mcp" }, extra: { command: "extra" } },
    },
    env: {},
  });
  const omp = JSON.parse(box.text(OMP_MCP_PATH)!).mcpServers;
  expect(omp).toEqual({
    corp: { type: "http", url: "https://control.test/relay/corp/mcp" },
    docs: { command: "local-docs", args: [] },
    lite: { type: "http", url: "https://control.test/relay/litellm/mcp" },
  });
  expect(result.servers.find((server) => server.name === "corp")!.layer).toBe("platform");
  expect(result.warnings.join("\n")).toContain('"corp" of the repository');
});

test("sand gateway: list, login with a key, logout; refuses a gateway that takes no key", async () => {
  const keys = new Map<string, string>();
  const client = {
    gateways: async () => ({
      gateways: [
        { name: "corp", auth: "entra" as const, default: true },
        { name: "litellm", auth: "personKey" as const, default: false, key: keys.has("litellm") ? "ok" as const : "none" as const, login: "https://l.example/ui" },
      ],
      catalog: { corp: {} },
    }),
    putGatewayKey: async (name: string, key: string) => void keys.set(name, key),
    deleteGatewayKey: async (name: string) => keys.delete(name),
  };
  const lines: string[] = [];
  const out = (line: string) => void lines.push(line);
  await gatewayCommand(client, [], { readKey: async () => "" }, out);
  expect(lines.join("\n")).toContain("litellm  personKey  your key: none (sand gateway login litellm)");
  expect(lines.join("\n")).toContain("Admin catalog: corp");
  await gatewayCommand(client, ["login", "litellm"], { readKey: async () => "  sk-1\n" }, out);
  expect(keys.get("litellm")).toBe("sk-1");
  expect(lines.join("\n")).toContain("Get a key at https://l.example/ui");
  await expect(gatewayCommand(client, ["login", "corp"], { readKey: async () => "x" }, out)).rejects.toThrow("takes no personal key");
  await expect(gatewayCommand(client, ["login", "nope"], { readKey: async () => "x" }, out)).rejects.toThrow('no gateway "nope"');
  await gatewayCommand(client, ["logout", "litellm"], { readKey: async () => "" }, out);
  expect(keys.has("litellm")).toBe(false);
});
