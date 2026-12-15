import { z } from "zod";
import { relayUrlProblem } from "./service.ts";

/**
 * MCP gateways of a deployment (`SAND_GATEWAYS`, docs/mcp.md, design in docs/mcp-design.md section 3). A gateway is a
 * relay with no service identity: every sandbox with the credentials outside can reach `/relay/<name>/*`. Sand adds the
 * credential of the gateway outside the sandbox. The gateway decides what the owner of the sandbox may do.
 */

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;

/** Headers that sand sets itself, or that would change the call: a gateway cannot use them for its key. */
const RESERVED_HEADERS = new Set([
  "host", "content-type", "content-length", "accept", "mcp-protocol-version", "mcp-session-id", "cookie", "connection",
  "x-sand-user", "x-sand-sandbox", "x-sand-session", "x-sand-labels", "x-sand-request-id", "x-sand-principal", "x-sand-profile",
  "x-switchboard-upstream-token",
]);

/** The header with a token of the agent identity of the sandbox for one resource: `<resource>=<token>`. */
export const UPSTREAM_TOKEN_HEADER = "x-switchboard-upstream-token";

/** A resource for an agent token, as the token endpoint of a sandbox takes it (an App ID URI, a URL or a GUID). */
const RESOURCE = /^[A-Za-z0-9][A-Za-z0-9:/._-]{0,199}$/;

const KeyHeader = z
  .string()
  .regex(HEADER)
  .refine((value) => !RESERVED_HEADERS.has(value.toLowerCase()), "a header that sand sets itself");

export const GatewayAuth = z.discriminatedUnion("kind", [
  /** A token of sand's identity (the managed identity in Azure) for `<audience>/.default`, as the service relay. */
  z.object({ kind: z.literal("entra"), audience: z.string().trim().min(1) }).strict(),
  /**
   * One key of the deployment. The control plane reads it from the variable `SAND_GATEWAY_KEY_<NAME>` (the name in
   * upper case, `-` as `_`); the deploy maps a Key Vault secret into it.
   */
  z.object({ kind: z.literal("sharedKey"), header: KeyHeader, prefix: z.string().max(40).optional() }).strict(),
  /** The key of the owner of the sandbox. The person stores it one time: `sand gateway login <name>`. */
  z.object({ kind: z.literal("personKey"), header: KeyHeader, prefix: z.string().max(40).optional(), login: z.string().url().optional() }).strict(),
]);
export type GatewayAuth = z.infer<typeof GatewayAuth>;

export const McpGateway = z
  .object({
    name: z.string().regex(NAME),
    url: z.string().min(1),
    /** The MCP endpoint under `url`. Default `/mcp`. */
    mcpPath: z.string().regex(/^\/[A-Za-z0-9._~\/-]*$/).optional(),
    auth: GatewayAuth,
    /** True: every sandbox gets the gateway as a server of the platform layer (when SAND_MCP_SERVERS is not set). */
    default: z.boolean().optional(),
    /** Send the x-sand-* headers (the owner, the person, the sandbox). Default: true for `entra`, false else. */
    identityHeaders: z.boolean().optional(),
    /**
     * The Entra resources of the gateway's `entra` upstreams, for example Azure DevOps
     * `499b84ac-1321-427f-aa17-267ca6975798`. For a sandbox with an agent identity, sand adds a token of that identity
     * for each resource (`x-switchboard-upstream-token: <resource>=<token>`), because Entra has no on-behalf-of
     * exchange for an app token. A sandbox of a person gets no such header. Needs the identity headers.
     */
    tokenResources: z.array(z.string().regex(RESOURCE)).max(4).optional(),
  })
  .strict()
  .refine((gateway) => !gateway.tokenResources?.length || (gateway.identityHeaders ?? gateway.auth.kind === "entra"), {
    message: "tokenResources needs the identity headers (identityHeaders, or auth kind entra)",
    path: ["tokenResources"],
  });
export type McpGateway = z.infer<typeof McpGateway>;

/** The variable of the shared key of a gateway. */
export function gatewayKeyVariable(name: string): string {
  return `SAND_GATEWAY_KEY_${name.toUpperCase().replaceAll("-", "_")}`;
}

/** The provider name under which the control plane keeps the personal key of a gateway (in the store of logins). */
export function gatewayKeyProvider(name: string): string {
  return `gateway:${name}`;
}

/** Whether sand sends the identity headers to this gateway. */
export function sendsIdentityHeaders(gateway: McpGateway): boolean {
  return gateway.identityHeaders ?? gateway.auth.kind === "entra";
}

/** Parse `SAND_GATEWAYS`. Empty or missing: no gateway. A malformed value stops the start. */
export function parseGateways(value: string | undefined): McpGateway[] {
  if (value === undefined || value.trim() === "") return [];
  const message = 'SAND_GATEWAYS must be a JSON array of {"name", "url", "auth": {"kind": "entra" | "sharedKey" | "personKey", ...}} (docs/mcp.md)';
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(message);
  }
  const result = z.array(McpGateway).safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`${message}: ${issue ? `${issue.path.join(".")}: ${issue.message}` : "not valid"}`);
  }
  const names = new Set<string>();
  return result.data.map((gateway) => {
    if (names.has(gateway.name)) throw new Error(`SAND_GATEWAYS has the name "${gateway.name}" more than once`);
    names.add(gateway.name);
    const problem = relayUrlProblem(gateway.url);
    if (problem) throw new Error(`SAND_GATEWAYS: the gateway "${gateway.name}": ${problem.replace("relay url", "url")}`);
    return { ...gateway, url: gateway.url.replace(/\/+$/, "") };
  });
}

/** What `GET /v1/gateways` gives for one gateway. */
export const GatewayInfo = z.object({
  name: z.string(),
  auth: z.enum(["entra", "sharedKey", "personKey"]),
  default: z.boolean(),
  /** personKey only: has the person stored a key? */
  key: z.enum(["none", "ok"]).optional(),
  login: z.string().optional(),
});
export type GatewayInfo = z.infer<typeof GatewayInfo>;
