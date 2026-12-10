import type { ExecRequest, ExecResult } from "../contract/types.ts";
import { SandError } from "../contract/types.ts";
import { CLAUDE_JSON_PATH, OMP_MCP_PATH, type SandboxFiles } from "./gateway.ts";
import {
  applyToSettings,
  type GatewayAccess,
  HARNESS_NAMES,
  kindOf,
  type McpEntry,
  type McpHarness,
  type McpLayerEntry,
  mergeLayers,
  type MergeResult,
  missingSecrets,
  parseEntries,
  parseRepositoryFile,
  renderFor,
  secretInSandbox,
  worksUnattended,
} from "./mcp-servers.ts";

/** The MCP entries of the sandbox (the profile and --mcp at create), without secret values. */
export const MCP_SELECTION_PATH = "/state/home/.sand/mcp.json";
/** The names of the servers that sand wrote in each harness file. */
export const MCP_WRITTEN_PATH = "/state/home/.sand/mcp-written.json";

export const HARNESS_FILES: Record<McpHarness, string> = { claude: CLAUDE_JSON_PATH, omp: OMP_MCP_PATH };

/** The part of the engine that this module uses. */
export interface McpSandbox extends SandboxFiles {
  exec(name: string, request: ExecRequest): Promise<ExecResult>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function readText(files: SandboxFiles, name: string, path: string): Promise<string | null> {
  try {
    return decoder.decode(await files.getFile(name, path));
  } catch (error) {
    if (error instanceof SandError && error.code === "not_found") return null;
    throw error;
  }
}

const LIST_REPOSITORY_FILES =
  'for f in /workspace/*/.sand/mcp.json; do [ -f "$f" ] || continue; printf "\\n@@sand-file %s\\n" "$f"; cat "$f"; done';

/** The `.sand/mcp.json` files of the repositories of the sandbox, sorted by path. */
export async function repositoryFiles(engine: McpSandbox, name: string): Promise<{ source: string; text: string }[]> {
  const result = await engine.exec(name, { argv: ["sh", "-c", LIST_REPOSITORY_FILES], cwd: "/", timeoutMs: 30_000 });
  const files: { source: string; text: string }[] = [];
  for (const part of decoder.decode(result.stdout).split("\n@@sand-file ").slice(1)) {
    const end = part.indexOf("\n");
    files.push({ source: part.slice(0, end), text: part.slice(end + 1) });
  }
  return files.sort((a, b) => a.source.localeCompare(b.source));
}

/**
 * Write the entries of the sandbox layer (no secret values: only the names of the variables). `repository: false`:
 * the repository files are not read.
 */
export async function writeSelection(
  files: SandboxFiles,
  name: string,
  entries: Record<string, McpLayerEntry>,
  options: { repository?: boolean } = {},
): Promise<void> {
  const body = { mcpServers: entries, ...(options.repository === false ? { repository: false } : {}) };
  await files.putFile(name, MCP_SELECTION_PATH, encoder.encode(`${JSON.stringify(body, null, 2)}\n`), 0o600);
}

export async function readSelection(files: SandboxFiles, name: string): Promise<{ entries: Record<string, McpLayerEntry>; repository: boolean }> {
  const text = await readText(files, name, MCP_SELECTION_PATH);
  if (text === null) return { entries: {}, repository: true };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SandError("invalid", `${MCP_SELECTION_PATH} in "${name}" is not correct JSON`);
  }
  const object = (json ?? {}) as { mcpServers?: unknown; repository?: unknown };
  return {
    entries: parseEntries(object.mcpServers, { secrets: true, where: MCP_SELECTION_PATH }),
    repository: object.repository !== false,
  };
}

export interface SyncOptions {
  /**
   * What the sandbox can reach (`relays`), the relays whose server every such sandbox gets (`platform`, default:
   * `relays`), and the admin catalog.
   */
  gateways: GatewayAccess & { platform?: string[]; catalog?: Record<string, McpEntry> };
  /** The environment of `sand`: the values of secret variables. */
  env: Record<string, string | undefined>;
  /** A run with no person (a prompt run): warn for the servers that need a sign-in. */
  unattended?: boolean;
  /** Only compute; write nothing. */
  dryRun?: boolean;
}

export interface SyncResult extends MergeResult {
  /** Per harness: servers not written, with the reason. */
  skipped: { name: string; reason: string }[];
  /** Files that sand did not change because they are not a JSON object. */
  unreadable: string[];
}

/** The platform layer: one gateway entry for each relay that the sandbox reaches with an MCP endpoint. */
export function platformEntries(relays: string[]): Record<string, McpEntry> {
  return Object.fromEntries(relays.map((relay) => [relay, { gateway: relay }]));
}

/**
 * Merge the MCP layers of a sandbox and write them into the settings of each harness (requirement MCP-1).
 * It is safe to call again: it reads the repository files and the environment again.
 */
export async function syncMcp(engine: McpSandbox, name: string, options: SyncOptions): Promise<SyncResult> {
  const warnings: string[] = [];
  const repositories: { source: string; entries: Record<string, McpLayerEntry> }[] = [];
  const selection = await readSelection(engine, name);
  let found: { source: string; text: string }[] = [];
  try {
    if (selection.repository) found = await repositoryFiles(engine, name);
  } catch (error) {
    warnings.push(`mcp: the repository files of "${name}" were not read: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const file of found) {
    try {
      repositories.push({ source: file.source, entries: parseRepositoryFile(file.text, file.source) });
    } catch (error) {
      warnings.push(`mcp: ${error instanceof Error ? error.message : String(error)}; the file is ignored`);
    }
  }
  const catalog = options.gateways.catalog ?? {};
  const required = Object.fromEntries(Object.entries(catalog).filter(([, entry]) => entry.required === true));
  const optional = Object.fromEntries(Object.entries(catalog).filter(([, entry]) => entry.required !== true));
  const merged = mergeLayers({
    platform: { ...platformEntries(options.gateways.platform ?? options.gateways.relays), ...required },
    sandbox: selection.entries,
    repositories,
    catalog: optional,
  });
  warnings.push(...merged.warnings);
  for (const key of missingSecrets(merged.servers, options.env)) {
    warnings.push(`mcp: the variable ${key} is not set here; the servers that need it keep what the sandbox has`);
  }
  const result: SyncResult = { servers: merged.servers, warnings, skipped: [], unreadable: [] };
  for (const server of merged.servers) {
    if (secretInSandbox(server.entry)) {
      warnings.push(`mcp: "${server.name}" keeps a secret in the sandbox. A gateway keeps it outside: sand docs mcp`);
    }
    if (options.unattended && !worksUnattended(server.entry)) {
      warnings.push(`mcp: "${server.name}" needs a sign-in in the sandbox; an unattended agent cannot use it. Use a gateway: sand docs mcp`);
    }
  }
  let writtenAll: Partial<Record<McpHarness, string[]>> = {};
  const writtenText = await readText(engine, name, MCP_WRITTEN_PATH);
  if (writtenText) {
    try {
      writtenAll = JSON.parse(writtenText) as Partial<Record<McpHarness, string[]>>;
    } catch {
      writtenAll = {};
    }
  }
  const nextWritten: Partial<Record<McpHarness, string[]>> = {};
  const skipped = new Map<string, string>();
  for (const harness of HARNESS_NAMES) {
    const rendered = renderFor(harness, merged.servers, options.gateways, options.env);
    for (const item of rendered.skipped) skipped.set(item.name, item.reason);
    const path = HARNESS_FILES[harness];
    const written = Array.isArray(writtenAll[harness]) ? writtenAll[harness]! : [];
    const current = (await readText(engine, name, path)) ?? "";
    const next = applyToSettings(current, rendered.entries, written, rendered.keep);
    if (next === null) {
      result.unreadable.push(path);
      nextWritten[harness] = written;
      continue;
    }
    nextWritten[harness] = [...Object.keys(rendered.entries), ...rendered.keep.filter((key) => written.includes(key))].sort();
    if (!options.dryRun && next !== current) await engine.putFile(name, path, encoder.encode(next), 0o600);
  }
  for (const [server, reason] of skipped) {
    result.skipped.push({ name: server, reason });
    warnings.push(`mcp: "${server}" is not written: ${reason}`);
  }
  for (const path of result.unreadable) warnings.push(`mcp: ${path} is not a JSON object; sand did not change it`);
  if (!options.dryRun) await engine.putFile(name, MCP_WRITTEN_PATH, encoder.encode(`${JSON.stringify(nextWritten)}\n`), 0o600);
  return result;
}

/** The lines of `sand mcp <name>`. */
export function describeServers(result: SyncResult): string[] {
  if (result.servers.length === 0) return ["No MCP servers. See: sand docs mcp"];
  const skipped = new Map(result.skipped.map((item) => [item.name, item.reason]));
  const rows = result.servers.map((server) => {
    const entry = server.entry;
    const target = "gateway" in entry ? `${entry.gateway}${entry.path ?? ""}${entry.tools ? ` (tools: ${entry.tools.join(", ")})` : ""}` : "command" in entry ? [entry.command, ...(entry.args ?? [])].join(" ") : entry.url;
    const notes: string[] = [];
    if (!worksUnattended(entry)) notes.push("needs a person");
    if (secretInSandbox(entry)) notes.push("secret in the sandbox (use a gateway: sand docs mcp)");
    if (skipped.has(server.name)) notes.push(`not written: ${skipped.get(server.name)}`);
    return [server.name, kindOf(entry), server.layer === "repository" ? `repository ${server.source}` : server.layer, target, notes.join("; ")];
  });
  const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, index) => (index < 3 ? cell.padEnd(widths[index]!) : cell)).join("  ").trimEnd());
}
