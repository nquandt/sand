// What a tool call row shows: the tool that the agent really called, not the generic tool that carried it.
// Pure, thus tested without a page.
import type { ToolDetail } from "@sand/client-core/types.ts";

export interface ToolView {
  /** The tool, without its MCP server: `get_pull_request`. */
  tool: string;
  /** The MCP server of the tool, when the name has one: `github`. */
  server?: string;
  /** The full name as the agent called it, after the unwrap: `github__get_pull_request`. */
  fullName: string;
  /** How the call reached the tool: through the meta-tool of an MCP gateway, or as an omp device (`xd://`). */
  via?: "gateway" | "device";
  detail: ToolDetail;
}

const CALL_TOOL = /(^|_)call_tool$/;
const TOOL_SEARCH = /(^|_)tool_search$/;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** `mcp__github__get_pr` and `github__get_pr` are tool `get_pr` of server `github`. A name without `__` has no server. */
export function splitToolName(name: string): { tool: string; server?: string } {
  const bare = name.startsWith("mcp__") ? name.slice(5) : name;
  const at = bare.indexOf("__");
  if (at <= 0 || at + 2 >= bare.length) return { tool: bare || name };
  return { server: bare.slice(0, at), tool: bare.slice(at + 2) };
}

/**
 * The view of a tool call. New transcripts already have the real tool (the omp converter unwraps device writes and
 * `call_tool`); this also covers stored transcripts and harnesses that pass the meta-tool through.
 */
export function describeTool(name: string, detail: ToolDetail): ToolView {
  let full = name, d = detail, via: ToolView["via"];
  // An omp device call from before the converter unwrapped it: only the device name is left.
  if (d.type === "write") {
    const device = /^xd:\/\/([^/?#\s]+)\/?$/.exec(d.path)?.[1];
    if (device) { full = device; via = "device"; d = { type: "other" }; }
  }
  if (CALL_TOOL.test(full) && d.type === "other" && isObject(d.input) && typeof d.input.name === "string" && d.input.name) {
    const args = d.input.arguments;
    full = d.input.name;
    via = "gateway";
    d = { ...d, input: isObject(args) ? args : {} };
  }
  if (TOOL_SEARCH.test(full) && d.type === "other" && isObject(d.input) && typeof d.input.query === "string") {
    d = { type: "search", query: d.input.query };
  }
  return { ...splitToolName(full), fullName: full, ...(via ? { via } : {}), detail: d };
}

/** The one line after the tool name: the command, the path, the query, or the intent of the call. */
export function toolSummary(view: ToolView): string {
  const d = view.detail;
  switch (d.type) {
    case "shell": return d.command;
    case "search": return d.query;
    case "fetch": return d.url;
    case "other": return d.title ?? argumentSummary(d.input);
    default: return d.path;
  }
}

/** A short text of the arguments, for a call without an intent: `number: 7, repo: sand`. */
export function argumentSummary(input: unknown): string {
  if (!isObject(input)) return typeof input === "string" ? input : "";
  return Object.entries(input)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(", ");
}
