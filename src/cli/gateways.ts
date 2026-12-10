import type { GatewayInfo } from "../contract/gateway.ts";
import { SandError } from "../contract/types.ts";

/** The gateway calls of the CLI. */
export interface GatewaysClient {
  gateways(): Promise<{ gateways: GatewayInfo[]; catalog: Record<string, unknown> }>;
  putGatewayKey(name: string, key: string): Promise<void>;
  deleteGatewayKey(name: string): Promise<boolean>;
}

const HELP = 'use "sand gateway", "sand gateway login <name>" (the key on standard input), or "sand gateway logout <name>"';

/** `sand gateway ...` (docs/mcp.md, "Gateways"). `readKey` reads the key: standard input, or a prompt. */
export async function gatewayCommand(
  client: GatewaysClient,
  args: string[],
  options: { json?: boolean; readKey: (prompt: string) => Promise<string> },
  out: (line: string) => void = console.log,
): Promise<number> {
  const [action = "list", name, ...rest] = args;
  if (action === "list") {
    const answer = await client.gateways();
    if (options.json) {
      out(JSON.stringify(answer, null, 2));
      return 0;
    }
    if (answer.gateways.length === 0) out("This deployment has no MCP gateway. See: sand docs mcp");
    for (const gateway of answer.gateways) {
      const key = gateway.auth === "personKey" ? (gateway.key === "ok" ? "  your key: stored" : `  your key: none (sand gateway login ${gateway.name})`) : "";
      out(`${gateway.name}  ${gateway.auth}${gateway.default ? "  default" : ""}${key}`);
    }
    const catalog = Object.keys(answer.catalog);
    if (catalog.length > 0) out(`Admin catalog: ${catalog.join(", ")}`);
    return 0;
  }
  if ((action !== "login" && action !== "logout") || !name || rest.length > 0) throw new SandError("invalid", HELP);
  const known = (await client.gateways()).gateways.find((gateway) => gateway.name === name);
  if (!known) throw new SandError("not_found", `no gateway "${name}". Run: sand gateway`);
  if (known.auth !== "personKey") throw new SandError("invalid", `the gateway "${name}" takes no personal key: the deployment signs in for you`);
  if (action === "logout") {
    out((await client.deleteGatewayKey(name)) ? `Removed your key for ${name}.` : `You had no key for ${name}.`);
    return 0;
  }
  if (known.login) out(`Get a key at ${known.login}`);
  const key = (await options.readKey(`Key for ${name}: `)).trim();
  if (!key) throw new SandError("invalid", "no key");
  await client.putGatewayKey(name, key);
  out(`Stored your key for ${name}. Every sandbox reaches it through sand; the key does not go into a sandbox.`);
  return 0;
}
