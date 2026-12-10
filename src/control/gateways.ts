import type { McpGateway } from "../contract/gateway.ts";
import { parseEntries, type McpEntry } from "../client/mcp-servers.ts";
import { SandError } from "../contract/types.ts";

/**
 * The admin catalog of MCP servers, `SAND_MCP_SERVERS` (docs/mcp.md): a JSON object name → entry. Every sandbox gets
 * these entries. Not set: each gateway with `default: true` is a required entry of its name. A malformed value stops
 * the start.
 */
export function parseMcpCatalog(value: string | undefined, gateways: McpGateway[], relays: string[]): Record<string, McpEntry> {
  if (value === undefined || value.trim() === "") {
    return Object.fromEntries(gateways.filter((gateway) => gateway.default === true).map((gateway) => [gateway.name, { gateway: gateway.name, required: true }]));
  }
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    throw new Error("SAND_MCP_SERVERS must be a JSON object of MCP entries (docs/mcp.md)");
  }
  let entries;
  try {
    entries = parseEntries(json, { secrets: false, catalog: true, where: "SAND_MCP_SERVERS" });
  } catch (error) {
    throw new Error(error instanceof SandError ? error.message : String(error));
  }
  const known = new Set([...gateways.map((gateway) => gateway.name), ...relays]);
  const out: Record<string, McpEntry> = {};
  for (const [name, entry] of Object.entries(entries)) {
    if ("disabled" in entry) throw new Error(`SAND_MCP_SERVERS: "${name}" cannot be "disabled" here`);
    if ("gateway" in entry && !known.has(entry.gateway)) {
      throw new Error(`SAND_MCP_SERVERS: "${name}" names the gateway "${entry.gateway}", which is not in SAND_GATEWAYS or a platform relay with "mcp"`);
    }
    out[name] = entry;
  }
  return out;
}

/** The owner of a sandbox as a principal for a gateway (docs/mcp-design.md, section 3.4). */
export function principalOf(entry: { userId: string; identity: string | null }): string {
  return entry.identity ? `agent:${entry.identity}` : `user:${entry.userId}`;
}
