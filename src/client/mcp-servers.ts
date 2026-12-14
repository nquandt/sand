import { SandError } from "../contract/types.ts";

/**
 * The MCP servers of a sandbox (docs/mcp.md, design in docs/mcp-design.md).
 *
 * One entry format for every layer: a gateway of the deployment (`gateway`), a program in the sandbox (`command`),
 * or a remote server (`url`). Sand merges the layers into one list and writes it into the settings of each harness.
 */

export const MCP_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
/** A tool pattern of a gateway entry: a full tool name, `*` for any text (as switchboard's `load`). */
export const TOOL_PATTERN = /^[A-Za-z0-9_.*-]{1,128}$/;
const MAX_TOOL_PATTERNS = 100;
export const HARNESS_NAMES = ["claude", "omp"] as const;
export type McpHarness = (typeof HARNESS_NAMES)[number];

interface Common {
  /** Only these harnesses get the entry. Not there: all. */
  harness?: McpHarness[];
  /** Admin catalog only: a weaker layer cannot remove or replace the entry. */
  required?: boolean;
}

export interface GatewayEntry extends Common {
  gateway: string;
  /** The path under the gateway. Default: "/mcp". */
  path?: string;
  /**
   * The tools that the harness gets in its tool list, as patterns (`github__get_me`, `github__*issue*`). Sand sends them
   * as `?load=` (switchboard's toolbox); the agent finds the other tools with `tool_search`. Not there: only the search.
   */
  tools?: string[];
  /** Refuse gateway tools outside `tools` at Sand's control-plane relay. */
  enforce?: boolean;
}

export interface CommandEntry extends Common {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  /** Names of variables whose values are secrets: read from the environment of `sand` when it writes the settings. */
  secretEnv?: string[];
  cwd?: string;
  /** false: the server needs a person (for example a sign-in). Default true. */
  unattended?: boolean;
}

export interface UrlEntry extends Common {
  url: string;
  transport?: "http" | "sse";
  auth?: "none" | "oauth" | "header";
  /** header → name of a variable with the secret value (with `auth: "header"`). */
  secretHeaders?: Record<string, string>;
}

/** `disabled: true` removes the name from the weaker layers. */
export interface DisabledEntry {
  disabled: true;
}

export type McpEntry = GatewayEntry | CommandEntry | UrlEntry;
export type McpLayerEntry = McpEntry | DisabledEntry;

export type McpKind = "gateway" | "command" | "url";

export function kindOf(entry: McpEntry): McpKind {
  return "gateway" in entry ? "gateway" : "command" in entry ? "command" : "url";
}

/** The layers, from strong to weak (docs/mcp-design.md, section 7). */
export type McpLayer = "platform" | "sandbox" | "repository" | "catalog";

export const LAYER_LABEL: Record<McpLayer, string> = {
  platform: "platform",
  sandbox: "sandbox (profile or --mcp)",
  repository: "repository",
  catalog: "admin catalog",
};

/** Looks like a token: a value that must be a secret, not a plain `env` value. */
const TOKEN_LIKE = [
  /^(sk|pk|rk)[-_][A-Za-z0-9_-]{16,}$/,
  /^gh[pousr]_[A-Za-z0-9]{20,}$/,
  /^github_pat_[A-Za-z0-9_]{20,}$/,
  /^xox[abprs]-[A-Za-z0-9-]{10,}$/,
  /^sbt_[A-Za-z0-9_-]+$/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /^AKIA[0-9A-Z]{16}$/,
  /^Bearer\s+\S{8,}$/i,
];

export function looksLikeSecret(value: string): boolean {
  return TOKEN_LIKE.some((pattern) => pattern.test(value.trim()));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new SandError("invalid", `${what} must be a list of strings`);
  }
  return value as string[];
}

function stringMap(value: unknown, what: string): Record<string, string> {
  if (!isObject(value) || Object.values(value).some((item) => typeof item !== "string")) {
    throw new SandError("invalid", `${what} must be an object of strings`);
  }
  return value as Record<string, string>;
}

export interface ParseOptions {
  /** false: `secretEnv` and `secretHeaders` are refused (a repository file, the admin catalog). */
  secrets: boolean;
  /** Where the entry is, for the error text. */
  where: string;
  /** true: the admin catalog, where `required` is allowed. */
  catalog?: boolean;
}

/** Check one entry. The result has only the known fields. */
export function parseEntry(name: string, value: unknown, options: ParseOptions): McpLayerEntry {
  const at = `${options.where}: the MCP server "${name}"`;
  if (!MCP_NAME.test(name)) throw new SandError("invalid", `${options.where}: "${name}" is not a server name (a-z, 0-9 and -, at most 40)`);
  if (!isObject(value)) throw new SandError("invalid", `${at} must be a JSON object`);
  if (value.disabled === true) {
    const others = Object.keys(value).filter((key) => key !== "disabled");
    if (others.length > 0) throw new SandError("invalid", `${at} has "disabled": true and other fields (${others.join(", ")})`);
    return { disabled: true };
  }
  if (value.disabled !== undefined && value.disabled !== false) throw new SandError("invalid", `${at}: "disabled" must be true or false`);
  const kinds = (["gateway", "command", "url"] as const).filter((key) => value[key] !== undefined);
  if (kinds.length !== 1) throw new SandError("invalid", `${at} must have exactly one of "gateway", "command" and "url"`);
  const common: Common = {};
  if (value.harness !== undefined) {
    const list = strings(value.harness, `${at}: "harness"`);
    for (const item of list) {
      if (!(HARNESS_NAMES as readonly string[]).includes(item)) throw new SandError("invalid", `${at}: unknown harness "${item}"`);
    }
    common.harness = list as McpHarness[];
  }
  if (value.required !== undefined) {
    if (!options.catalog) throw new SandError("invalid", `${at}: "required" is only for the admin catalog`);
    if (typeof value.required !== "boolean") throw new SandError("invalid", `${at}: "required" must be true or false`);
    if (value.required) common.required = true;
  }
  const known = (keys: string[]) => {
    const extra = Object.keys(value).filter((key) => !keys.includes(key) && key !== "harness" && key !== "disabled" && key !== "required");
    if (extra.length > 0) throw new SandError("invalid", `${at} has unknown fields: ${extra.join(", ")}`);
  };
  const noSecrets = (field: string) => {
    if (!options.secrets) throw new SandError("invalid", `${at}: "${field}" is not allowed here. Put secrets in your profile, or use a gateway`);
  };
  switch (kinds[0]) {
    case "gateway": {
      known(["gateway", "path", "tools", "enforce"]);
      if (typeof value.gateway !== "string" || !MCP_NAME.test(value.gateway)) throw new SandError("invalid", `${at}: "gateway" must be a gateway name`);
      const entry: GatewayEntry = { ...common, gateway: value.gateway };
      if (value.path !== undefined) {
        if (typeof value.path !== "string" || !validPath(value.path)) {
          throw new SandError("invalid", `${at}: "path" must start with "/" and have no "..", "\\", query or fragment`);
        }
        entry.path = value.path;
      }
      if (value.tools !== undefined) {
        const tools = strings(value.tools, `${at}: "tools"`);
        for (const tool of tools) {
          if (!TOOL_PATTERN.test(tool)) throw new SandError("invalid", `${at}: "${tool}" is not a tool pattern (a tool name; * for any text)`);
        }
        if (tools.length > MAX_TOOL_PATTERNS) throw new SandError("invalid", `${at}: "tools" has more than ${MAX_TOOL_PATTERNS} patterns`);
        if (tools.length > 0) entry.tools = [...new Set(tools)];
      }
      if (value.enforce !== undefined) {
        if (typeof value.enforce !== "boolean") throw new SandError("invalid", `${at}: "enforce" must be true or false`);
        if (value.enforce) entry.enforce = true;
      }
      return entry;
    }
    case "command": {
      known(["command", "args", "env", "secretEnv", "cwd", "unattended"]);
      if (typeof value.command !== "string" || value.command.trim() === "") throw new SandError("invalid", `${at}: "command" must be a program`);
      const entry: CommandEntry = { ...common, command: value.command };
      if (value.args !== undefined) entry.args = strings(value.args, `${at}: "args"`);
      if (value.env !== undefined) {
        entry.env = stringMap(value.env, `${at}: "env"`);
        for (const [key, item] of Object.entries(entry.env)) {
          if (!ENV_NAME.test(key)) throw new SandError("invalid", `${at}: "${key}" is not a variable name`);
          if (looksLikeSecret(item)) throw new SandError("invalid", `${at}: "env.${key}" looks like a secret. Use "secretEnv": ["${key}"]`);
        }
      }
      if (value.secretEnv !== undefined) {
        noSecrets("secretEnv");
        entry.secretEnv = strings(value.secretEnv, `${at}: "secretEnv"`);
        for (const key of entry.secretEnv) if (!ENV_NAME.test(key)) throw new SandError("invalid", `${at}: "${key}" is not a variable name`);
      }
      if (value.cwd !== undefined) {
        if (typeof value.cwd !== "string" || !value.cwd.startsWith("/")) throw new SandError("invalid", `${at}: "cwd" must be an absolute path`);
        entry.cwd = value.cwd;
      }
      if (value.unattended !== undefined) {
        if (typeof value.unattended !== "boolean") throw new SandError("invalid", `${at}: "unattended" must be true or false`);
        entry.unattended = value.unattended;
      }
      return entry;
    }
    case "url": {
      known(["url", "transport", "auth", "secretHeaders"]);
      if (typeof value.url !== "string") throw new SandError("invalid", `${at}: "url" must be an address`);
      let url: URL;
      try {
        url = new URL(value.url);
      } catch {
        throw new SandError("invalid", `${at}: "${value.url}" is not an address`);
      }
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new SandError("invalid", `${at}: the address must be https:// or http://`);
      if (url.username || url.password) throw new SandError("invalid", `${at}: the address must have no user or password`);
      const entry: UrlEntry = { ...common, url: value.url };
      if (value.transport !== undefined) {
        if (value.transport !== "http" && value.transport !== "sse") throw new SandError("invalid", `${at}: "transport" must be "http" or "sse"`);
        entry.transport = value.transport;
      }
      if (value.auth !== undefined) {
        if (value.auth !== "none" && value.auth !== "oauth" && value.auth !== "header") {
          throw new SandError("invalid", `${at}: "auth" must be "none", "oauth" or "header"`);
        }
        entry.auth = value.auth;
      }
      if (value.secretHeaders !== undefined) {
        noSecrets("secretHeaders");
        if (entry.auth !== "header") throw new SandError("invalid", `${at}: "secretHeaders" needs "auth": "header"`);
        entry.secretHeaders = stringMap(value.secretHeaders, `${at}: "secretHeaders"`);
        for (const [header, variable] of Object.entries(entry.secretHeaders)) {
          if (!HEADER_NAME.test(header)) throw new SandError("invalid", `${at}: "${header}" is not a header name`);
          if (!ENV_NAME.test(variable)) throw new SandError("invalid", `${at}: "${variable}" is not a variable name`);
        }
      } else if (entry.auth === "header") {
        throw new SandError("invalid", `${at}: "auth": "header" needs "secretHeaders"`);
      }
      return entry;
    }
  }
  throw new SandError("invalid", `${at} has an unknown kind`);
}

function validPath(path: string): boolean {
  if (!path.startsWith("/") || path.includes("\\") || /[?#]/.test(path) || /%2f|%5c/i.test(path)) return false;
  return !path.split("/").some((segment) => /^(\.|%2e){1,2}$/i.test(segment));
}

/** Check a map of entries (an `mcpServers` object). */
export function parseEntries(value: unknown, options: ParseOptions): Record<string, McpLayerEntry> {
  if (value === undefined) return {};
  if (!isObject(value)) throw new SandError("invalid", `${options.where}: "mcpServers" must be a JSON object`);
  const out: Record<string, McpLayerEntry> = {};
  for (const [name, entry] of Object.entries(value)) out[name] = parseEntry(name, entry, options);
  return out;
}

/** Read the text of a `.sand/mcp.json` file of a repository. */
export function parseRepositoryFile(text: string, where: string): Record<string, McpLayerEntry> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new SandError("invalid", `${where} is not correct JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isObject(json)) throw new SandError("invalid", `${where} must hold a JSON object`);
  const extra = Object.keys(json).filter((key) => key !== "mcpServers");
  if (extra.length > 0) throw new SandError("invalid", `${where} has unknown keys: ${extra.join(", ")}`);
  return parseEntries(json.mcpServers, { secrets: false, where });
}

/** One server of the merged list. */
export interface MergedServer {
  name: string;
  entry: McpEntry;
  layer: McpLayer;
  /** For a repository entry: the file. */
  source?: string;
}

export interface MergeInput {
  /** The platform layer: it cannot be removed or replaced. */
  platform: Record<string, McpEntry>;
  /** The entries of the sandbox: profile and --mcp (or the service). */
  sandbox: Record<string, McpLayerEntry>;
  /** Each repository file, sorted by folder. */
  repositories: { source: string; entries: Record<string, McpLayerEntry> }[];
  /** The optional entries of the admin catalog: the weakest layer. */
  catalog?: Record<string, McpEntry>;
}

export interface MergeResult {
  servers: MergedServer[];
  warnings: string[];
}

/** True when both are gateway entries for the same gateway and path. */
function sameGateway(a: McpLayerEntry, b: McpLayerEntry): a is GatewayEntry {
  return "gateway" in a && "gateway" in b && a.gateway === b.gateway && (a.path ?? "/mcp") === (b.path ?? "/mcp");
}

/**
 * Merge the layers (docs/mcp-design.md, section 7). A stronger layer wins the whole entry. One exception: entries of
 * a name for the same gateway and path join their `tools`, also with the platform layer. Thus a profile or a
 * repository can load tools of the platform gateway.
 */
export function mergeLayers(input: MergeInput): MergeResult {
  const warnings: string[] = [];
  const chosen = new Map<string, MergedServer>();
  const removed = new Set<string>();
  for (const [name, entry] of Object.entries(input.platform)) chosen.set(name, { name, entry, layer: "platform" });
  const take = (layer: McpLayer, entries: Record<string, McpLayerEntry>, source?: string) => {
    for (const [name, entry] of Object.entries(entries)) {
      const there = chosen.get(name);
      if (there && sameGateway(there.entry, entry)) {
        const tools = [...new Set([...(there.entry as GatewayEntry).tools ?? [], ...(entry as GatewayEntry).tools ?? []])];
        if (tools.length > 0) there.entry = { ...there.entry, tools } as GatewayEntry;
        continue;
      }
      if (there?.layer === "platform") {
        warnings.push(`mcp: "${name}" of the ${LAYER_LABEL[layer]}${source ? ` (${source})` : ""} is ignored: the platform has a server of that name`);
        continue;
      }
      if (there || removed.has(name)) {
        if (there && layer === "repository" && there.layer === "repository") {
          warnings.push(`mcp: "${name}" is in ${there.source} and ${source}; ${there.source} wins`);
        } else if (there && !("disabled" in entry)) {
          warnings.push(`mcp: "${name}" of the ${LAYER_LABEL[there.layer]} replaces the one of the ${LAYER_LABEL[layer]}`);
        }
        continue;
      }
      if ("disabled" in entry) {
        removed.add(name);
        continue;
      }
      chosen.set(name, { name, entry, layer, ...(source ? { source } : {}) });
    }
  };
  take("sandbox", input.sandbox);
  for (const repository of input.repositories) take("repository", repository.entries, repository.source);
  take("catalog", input.catalog ?? {});
  return { servers: [...chosen.values()].sort((a, b) => a.name.localeCompare(b.name)), warnings };
}

/** Does the server work with no person there? */
export function worksUnattended(entry: McpEntry): boolean {
  if ("url" in entry) return entry.auth !== "oauth";
  if ("command" in entry) return entry.unattended !== false;
  return true;
}

/** Does the server put a secret in the sandbox? */
export function secretInSandbox(entry: McpEntry): boolean {
  if ("command" in entry) return (entry.secretEnv?.length ?? 0) > 0;
  if ("url" in entry) return entry.auth === "oauth" || Object.keys(entry.secretHeaders ?? {}).length > 0;
  return false;
}

/** What a sandbox can reach, for the rendering of `gateway` entries. */
export interface GatewayAccess {
  /** The address of the control plane in the files of the sandbox (the proxy for a local proxy). Null: none. */
  base: string | null;
  /** The relays that this sandbox can reach. */
  relays: string[];
}

/** The settings entry of a harness for one server. Null: the server cannot be written (with the reason). */
export type HarnessEntry = Record<string, unknown>;

export interface RenderResult {
  entries: Record<string, HarnessEntry>;
  /** Servers that are not written, with the reason. */
  skipped: { name: string; reason: string }[];
  /** Names of servers whose secret is not in the environment now: the entry in the file stays as it is. */
  keep: string[];
}

/**
 * The settings entries of one harness. `env` gives the values of secret variables (the environment of `sand`).
 * A server whose secret is missing is in `keep`: the file keeps the entry that it has (from an earlier write).
 */
export function renderFor(
  harness: McpHarness,
  servers: MergedServer[],
  gateways: GatewayAccess,
  env: Record<string, string | undefined>,
): RenderResult {
  const result: RenderResult = { entries: {}, skipped: [], keep: [] };
  for (const { name, entry } of servers) {
    if (entry.harness && !entry.harness.includes(harness)) continue;
    if ("gateway" in entry) {
      if (!gateways.base) {
        result.skipped.push({ name, reason: "the sandbox has no control plane with its credentials outside" });
        continue;
      }
      if (!gateways.relays.includes(entry.gateway)) {
        result.skipped.push({ name, reason: `this sandbox cannot reach the gateway "${entry.gateway}"` });
        continue;
      }
      const url = `${gatewayUrl(gateways.base, entry.gateway, entry.path)}${loadQuery(entry.tools)}`;
      result.entries[name] = { type: "http", url };
      continue;
    }
    if ("command" in entry) {
      const out: HarnessEntry = { command: entry.command, args: entry.args ?? [] };
      const vars: Record<string, string> = { ...(entry.env ?? {}) };
      const missing = (entry.secretEnv ?? []).filter((key) => env[key] === undefined);
      if (missing.length > 0) {
        result.keep.push(name);
        continue;
      }
      for (const key of entry.secretEnv ?? []) vars[key] = env[key]!;
      if (Object.keys(vars).length > 0) out.env = vars;
      if (entry.cwd) out.cwd = entry.cwd;
      result.entries[name] = out;
      continue;
    }
    const out: HarnessEntry = { type: entry.transport ?? "http", url: entry.url };
    if (entry.secretHeaders) {
      const missing = Object.values(entry.secretHeaders).filter((key) => env[key] === undefined);
      if (missing.length > 0) {
        result.keep.push(name);
        continue;
      }
      out.headers = Object.fromEntries(Object.entries(entry.secretHeaders).map(([header, key]) => [header, env[key]!]));
    }
    result.entries[name] = out;
  }
  return result;
}

/** The address of a gateway entry on the control plane, with no query. */
export function gatewayUrl(base: string, gateway: string, path?: string): string {
  return `${base.replace(/\/+$/, "")}/relay/${encodeURIComponent(gateway)}${path ?? "/mcp"}`;
}

/** The `?load=` query of tool patterns (switchboard's toolbox). The pattern characters need no encoding. */
export function loadQuery(tools: string[] | undefined): string {
  return tools && tools.length > 0 ? `?load=${tools.join(",")}` : "";
}

/** The variables that the entries need and that are not in `env`. */
export function missingSecrets(servers: MergedServer[], env: Record<string, string | undefined>): string[] {
  const names = new Set<string>();
  for (const { entry } of servers) {
    const keys = "command" in entry ? (entry.secretEnv ?? []) : "url" in entry ? Object.values(entry.secretHeaders ?? {}) : [];
    for (const key of keys) if (env[key] === undefined) names.add(key);
  }
  return [...names].sort();
}

/**
 * The text of a settings file with the servers of sand. `written` is the list of names that sand wrote before:
 * a name that left the list is removed, and a server that sand did not write stays. A server in `keep` stays as it is.
 * Null: the file is not a JSON object, and sand does not overwrite it.
 */
export function applyToSettings(
  text: string,
  entries: Record<string, HarnessEntry>,
  written: string[],
  keep: string[] = [],
): string | null {
  let root: unknown = {};
  if (text.trim() !== "") {
    try {
      root = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!isObject(root)) return null;
  const servers = root.mcpServers;
  if (servers !== undefined && !isObject(servers)) return null;
  const current = { ...((servers ?? {}) as Record<string, unknown>) };
  for (const name of written) if (!(name in entries) && !keep.includes(name)) delete current[name];
  for (const [name, entry] of Object.entries(entries)) current[name] = entry;
  const before = JSON.stringify(servers ?? {});
  const after = JSON.stringify(current);
  if (before === after) return text;
  root.mcpServers = current;
  return `${JSON.stringify(root, null, 2)}\n`;
}
