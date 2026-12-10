import { expect, test } from "bun:test";
import { CLAUDE_JSON_PATH, connectSandbox, OMP_MCP_PATH, OUTSIDE_TOKEN, withMcpServer, type SandboxAccess } from "../src/client/gateway.ts";
import { SandError } from "../src/contract/types.ts";

const URL_OF = "https://control.test/relay/planner/mcp";

test("withMcpServer adds the HTTP server and keeps the other settings", () => {
  expect(JSON.parse(withMcpServer("", "planner", URL_OF)!)).toEqual({ mcpServers: { planner: { type: "http", url: URL_OF } } });
  const other = JSON.stringify({ theme: "dark", mcpServers: { local: { command: "x" } }, projects: { "/workspace": {} } });
  expect(JSON.parse(withMcpServer(other, "planner", URL_OF)!)).toEqual({
    theme: "dark",
    mcpServers: { local: { command: "x" }, planner: { type: "http", url: URL_OF } },
    projects: { "/workspace": {} },
  });
  // A second run changes nothing.
  const once = withMcpServer(other, "planner", URL_OF)!;
  expect(withMcpServer(once, "planner", URL_OF)).toBe(once);
  // An old entry of the same name gets the new URL, without extra fields (for example a header).
  const old = JSON.stringify({ mcpServers: { planner: { type: "http", url: "https://old/relay/planner/mcp", headers: { a: "b" } } } });
  expect(JSON.parse(withMcpServer(old, "planner", URL_OF)!).mcpServers.planner).toEqual({ type: "http", url: URL_OF });
  // Sand does not overwrite a file that it cannot read.
  expect(withMcpServer("{ not json", "planner", URL_OF)).toBeNull();
  expect(withMcpServer("[]", "planner", URL_OF)).toBeNull();
  expect(withMcpServer(JSON.stringify({ mcpServers: [] }), "planner", URL_OF)).toBeNull();
});

function sandboxFiles(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial).map(([path, text]) => [path, new TextEncoder().encode(text)]));
  return {
    files,
    text: (path: string) => (files.has(path) ? new TextDecoder().decode(files.get(path)) : undefined),
    api: {
      putFile: async (_name: string, path: string, data: Uint8Array) => void files.set(path, new Uint8Array(data)),
      getFile: async (_name: string, path: string) => {
        const data = files.get(path);
        if (!data) throw new SandError("not_found", `no file ${path}`);
        return data;
      },
    },
  };
}

const control = (access: SandboxAccess) => ({
  url: "https://control.test",
  logins: async () => [],
  sandboxToken: async () => OUTSIDE_TOKEN,
  sandboxAccess: async () => access,
  revokeSandbox: async () => 0,
});

test("connectSandbox writes the relay MCP server, with no token, for a service sandbox", async () => {
  const box = sandboxFiles({ [CLAUDE_JSON_PATH]: JSON.stringify({ numStartups: 3 }) });
  await connectSandbox(box.api, control({ identity: null, credentialsOutside: true, proxy: "cloud", mcpRelay: "planner" }), { id: "sbx-1", name: "one" });
  const omp = JSON.parse(box.text(OMP_MCP_PATH)!);
  const claude = JSON.parse(box.text(CLAUDE_JSON_PATH)!);
  expect(omp).toEqual({ mcpServers: { planner: { type: "http", url: URL_OF } } });
  expect(claude).toEqual({ numStartups: 3, mcpServers: { planner: { type: "http", url: URL_OF } } });
  // A URL only: the egress proxy adds the sandbox token outside the sandbox.
  for (const text of [box.text(OMP_MCP_PATH)!, box.text(CLAUDE_JSON_PATH)!]) {
    expect(text).not.toContain("sbt_");
    expect(text).not.toContain("authorization");
  }
});

test("connectSandbox writes no MCP server without a relay, and keeps a file it cannot read", async () => {
  const plain = sandboxFiles();
  await connectSandbox(plain.api, control({ identity: null, credentialsOutside: true, proxy: "cloud", mcpRelay: null }), { id: "sbx-2", name: "two" });
  expect(plain.text(OMP_MCP_PATH)).toBeUndefined();
  expect(plain.text(CLAUDE_JSON_PATH)).toBeUndefined();

  const broken = sandboxFiles({ [OMP_MCP_PATH]: "{ edited by hand" });
  await connectSandbox(broken.api, control({ identity: null, credentialsOutside: true, proxy: "cloud", mcpRelay: "planner" }), { id: "sbx-3", name: "three" });
  expect(broken.text(OMP_MCP_PATH)).toBe("{ edited by hand");
  expect(JSON.parse(broken.text(CLAUDE_JSON_PATH)!).mcpServers.planner.url).toBe(URL_OF);
});

test("connectSandbox writes the own relay and every platform relay", async () => {
  const box = sandboxFiles();
  await connectSandbox(
    box.api,
    control({ identity: null, credentialsOutside: true, proxy: "cloud", mcpRelay: "planner", mcpRelays: ["planner", "switchboard"] }),
    { id: "sbx-4", name: "four" },
  );
  const omp = JSON.parse(box.text(OMP_MCP_PATH)!);
  expect(omp).toEqual({
    mcpServers: {
      planner: { type: "http", url: URL_OF },
      switchboard: { type: "http", url: "https://control.test/relay/switchboard/mcp" },
    },
  });
  expect(JSON.parse(box.text(CLAUDE_JSON_PATH)!).mcpServers.switchboard.url).toBe("https://control.test/relay/switchboard/mcp");
});
