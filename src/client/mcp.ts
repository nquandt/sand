import type { ExecRequest, ExecResult } from "../contract/types.ts";

/**
 * The MCP servers of a sandbox that a move can break (requirement MCP-4).
 *
 * The files of a sandbox move with it, thus a server that the harness starts
 * as a program in the sandbox moves too. A server at an address of the local
 * computer does not exist for a sandbox on a different backend.
 */

export interface McpServer {
  name: string;
  /** The settings file that has the server. */
  file: string;
  /** The address or the command that points to the local computer. */
  target: string;
}

const LOCAL_HOST = /(^|[/@\s"'=])(localhost|127(?:\.\d{1,3}){3}|\[::1\]|host\.docker\.internal|[a-z0-9-]+\.local)(?=[:/\s"']|$)/i;

/** The settings files of the harnesses that sand knows. */
const LIST_FILES =
  'for f in "$HOME/.claude.json" "$HOME/.omp/agent/mcp.json" /workspace/.mcp.json /workspace/*/.mcp.json ' +
  '/workspace/*/.omp/mcp.json; do [ -f "$f" ] || continue; printf "\\n@@sand-file %s\\n" "$f"; cat "$f"; done';

/** Find the servers in one settings file that point to the local computer. */
export function localServers(file: string, text: string): McpServer[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const found: McpServer[] = [];
  const read = (servers: unknown) => {
    if (!servers || typeof servers !== "object") return;
    for (const [name, value] of Object.entries(servers as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const server = value as { url?: unknown; command?: unknown; args?: unknown };
      const parts = [server.url, server.command, ...(Array.isArray(server.args) ? server.args : [])].filter(
        (part): part is string => typeof part === "string",
      );
      const target = parts.find((part) => LOCAL_HOST.test(part));
      if (target) found.push({ name, file, target });
    }
  };
  const root = json as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> };
  read(root.mcpServers);
  // Claude Code also keeps servers for each project folder.
  for (const project of Object.values(root.projects ?? {})) read(project?.mcpServers);
  return found;
}

export async function localMcpServers(
  engine: { exec(name: string, request: ExecRequest): Promise<ExecResult> },
  name: string,
): Promise<McpServer[]> {
  const result = await engine.exec(name, { argv: ["sh", "-c", LIST_FILES], cwd: "/" });
  const found: McpServer[] = [];
  for (const part of new TextDecoder().decode(result.stdout).split("\n@@sand-file ").slice(1)) {
    const end = part.indexOf("\n");
    found.push(...localServers(part.slice(0, end), part.slice(end + 1)));
  }
  return found;
}
