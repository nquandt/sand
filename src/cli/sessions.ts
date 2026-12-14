/**
 * `sand sessions`: the first client of the session API (docs/ui-plan.md, phase 1, steps 8 and 9). Preview.
 *
 * - `sand sessions [list] [--archived] [--json]`: the sessions, the newest first.
 * - `sand sessions show <id> [--json]`: the record and the transcript of one session.
 * - `sand sessions search <text> [--json]`: the transcript items that contain the text.
 */
import type { Item, Session, SessionPullRequest } from "../contract/session.ts";
import { SandError } from "../contract/types.ts";
import type { SessionSearchHit } from "../client/control.ts";

/** The calls of the control client that this command uses. A test can give a fake. */
export interface SessionsClient {
  sessions(filter?: { archived?: boolean; limit?: number }): Promise<Session[]>;
  session(id: string): Promise<{ session: Session }>;
  sessionItems(id: string, limit?: number): Promise<Item[]>;
  searchSessions(query: string, limit?: number): Promise<SessionSearchHit[]>;
}

export interface SessionsOptions {
  archived?: boolean;
  json?: boolean;
  limit?: number;
}

/** Run `sand sessions`. `args` are the positionals after "sessions". Returns the exit code. */
export async function sessionsCommand(
  client: SessionsClient,
  args: string[],
  options: SessionsOptions,
  out: (line: string) => void = console.log,
): Promise<number> {
  const [sub = "list", ...rest] = args;
  switch (sub) {
    case "list": {
      const sessions = await client.sessions({ archived: options.archived, limit: options.limit });
      if (options.json) return out(JSON.stringify(sessions, null, 2)), 0;
      if (sessions.length === 0) return out("No sessions."), 0;
      for (const line of sessionRows(sessions)) out(line);
      return 0;
    }
    case "show": {
      const id = rest[0];
      if (!id) throw new SandError("invalid", '"sand sessions show" needs a session ID');
      const { session } = await client.session(id);
      const items = await client.sessionItems(id, options.limit);
      if (options.json) return out(JSON.stringify({ session, items }, null, 2)), 0;
      out(`${session.title}  (${session.id})`);
      out(`${session.mode} ${session.source}, ${session.harness} on ${session.backend}, ${session.status}${session.attention === "none" ? "" : ` (${session.attention})`}`);
      out(`Created ${session.createdAt}, changed ${session.updatedAt}${session.archivedAt ? `, archived ${session.archivedAt}` : ""}`);
      for (const line of pullRequestLines(session.pullRequests ?? [])) out(line);
      if (items.length === 0) {
        out("");
        out(session.mode === "terminal" ? "A terminal session has no transcript. Open it with: sand agent <sandbox name>" : "No items.");
        return 0;
      }
      for (const line of transcriptLines(items)) out(line);
      return 0;
    }
    case "search": {
      const query = rest.join(" ").trim();
      if (!query) throw new SandError("invalid", '"sand sessions search" needs a text');
      const hits = await client.searchSessions(query, options.limit);
      if (options.json) return out(JSON.stringify(hits, null, 2)), 0;
      if (hits.length === 0) return out(`No item contains "${query}".`), 0;
      for (const hit of hits) out(`${hit.sessionId}  ${hit.sessionTitle}  [${hit.kind}]  ${oneLine(hit.snippet)}`);
      return 0;
    }
    default:
      throw new SandError("invalid", `the sessions commands are list, show, and search, not "${sub}"`);
  }
}

/** The table of `sand sessions list`. */
export function sessionRows(sessions: Session[]): string[] {
  const rows = [
    ["ID", "TITLE", "MODE", "HARNESS", "BACKEND", "STATUS", "CHANGED"],
    ...sessions.map((s) => [
      s.id,
      clip(s.title, 40),
      s.mode === "chat" && s.source === "capture" ? "capture" : s.mode,
      s.harness,
      s.backend,
      s.attention === "none" ? s.status : `${s.status} (${s.attention})`,
      s.updatedAt.slice(0, 16).replace("T", " "),
    ]),
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd());
}

/**
 * The pull requests that the session opened (docs/git.md, "The pull requests of a session"): one line each, for
 * example `Pull request: https://github.com/o/r/pull/7 (o/r#7, agent/x -> main, draft)`.
 */
export function pullRequestLines(pullRequests: SessionPullRequest[]): string[] {
  return pullRequests.map((pr) => {
    const parts = [`${pr.repository}#${pr.number}`];
    if (pr.head || pr.base) parts.push(`${pr.head ?? "?"} -> ${pr.base ?? "?"}`);
    if (pr.draft) parts.push("draft");
    return `Pull request: ${pr.url} (${parts.join(", ")})`;
  });
}

/** The transcript as text: one block for each item. */
export function transcriptLines(items: Item[]): string[] {
  const lines: string[] = [];
  for (const item of items) {
    lines.push("");
    switch (item.kind) {
      case "user_message":
        lines.push(...prefix(item.text, "> "));
        break;
      case "assistant_message":
        lines.push(...item.text.split("\n"));
        break;
      case "reasoning":
        lines.push(`(reasoning) ${clip(oneLine(item.text), 100)}`);
        break;
      case "tool_call": {
        const summary = toolSummary(item.detail);
        lines.push(`[${item.name}] ${item.status}${summary ? `: ${summary}` : ""}${item.error ? ` - ${clip(oneLine(item.error), 100)}` : ""}`);
        break;
      }
      case "todo":
        for (const entry of item.entries) lines.push(`${entry.status === "completed" ? "[x]" : entry.status === "in_progress" ? "[>]" : "[ ]"} ${entry.text}`);
        break;
      case "subagent":
        lines.push(`(subagent ${item.agent ?? ""}) ${item.title ?? ""} - ${item.status}`.replace(/\s+/g, " "));
        break;
      case "background_job":
        lines.push(`(background) ${item.label} - ${item.status}`);
        break;
      case "compaction":
        lines.push(`(compaction ${item.status})`);
        break;
      case "notice":
        lines.push(`-- ${item.text}`);
        break;
    }
  }
  return lines;
}

/** A short text from the detail of a tool call: the command, the path, or the query. */
function toolSummary(detail: unknown): string {
  if (!detail || typeof detail !== "object") return "";
  const value = detail as Record<string, unknown>;
  for (const key of ["command", "path", "query", "pattern", "url", "title"]) {
    if (typeof value[key] === "string" && value[key]) return clip(oneLine(value[key] as string), 100);
  }
  return "";
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const prefix = (text: string, mark: string) => text.split("\n").map((line) => `${mark}${line}`);
