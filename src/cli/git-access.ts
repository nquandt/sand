import type { GitAccessRequestView, GitFailureView, GitGrantView } from "../contract/repo-spec.ts";
import { SandError } from "../contract/types.ts";

/**
 * The Git approvals in the CLI (slice A2 of docs/repository-approvals.md, section 6.7): `sand approvals`,
 * `sand approve <id>`, `sand deny <id>`, `sand grants [<sandbox>]`, `sand revoke <grant id>`.
 */

export const GIT_ACCESS_COMMANDS = ["approvals", "approve", "deny", "grants", "revoke", "git-failures"] as const;
export type GitAccessCommand = (typeof GIT_ACCESS_COMMANDS)[number];

export function isGitAccessCommand(command: string | undefined): command is GitAccessCommand {
  return (GIT_ACCESS_COMMANDS as readonly string[]).includes(command ?? "");
}

/** The calls of the control plane that the commands make. */
export interface GitAccessClient {
  gitAccessRequests(status?: string): Promise<GitAccessRequestView[]>;
  decideGitAccess(id: string, decision: "approve" | "deny"): Promise<{ request: GitAccessRequestView; grant: GitGrantView | null }>;
  gitGrants(sandbox?: string): Promise<GitGrantView[]>;
  revokeGitGrant(id: string): Promise<GitGrantView>;
  gitFailures(filter: { request?: string; sandbox?: string; all?: boolean }): Promise<GitFailureView[]>;
}

/** A parsed command line. */
export type GitAccessAction =
  | { action: "list"; all: boolean }
  | { action: "approve"; id: string }
  | { action: "deny"; id: string }
  | { action: "grants"; sandbox?: string }
  | { action: "revoke"; id: string }
  | { action: "failures"; request?: string; sandbox?: string; all: boolean };

const REQUEST_ID = /^acc_[0-9a-f]{24}$/;
const GRANT_ID = /^grt_[0-9a-f]{24}$/;

/** Parse the positionals after the command (`args`) and `--all` of `sand approvals`. Throws "invalid". */
export function parseGitAccess(command: GitAccessCommand, args: string[], options: { all?: boolean } = {}): GitAccessAction {
  switch (command) {
    case "approvals":
      if (args.length > 0) throw new SandError("invalid", 'use "sand approvals [--all]"');
      return { action: "list", all: options.all === true };
    case "approve":
    case "deny": {
      if (args.length !== 1 || !REQUEST_ID.test(args[0]!)) {
        if (command === "approve" && args[0] === "--remember") throw new SandError("invalid", '"sand approve --remember" ("Always approve for me") comes in a later version');
        throw new SandError("invalid", `use "sand ${command} <request ID>"; the ID is acc_ and 24 hexadecimal characters (see "sand approvals")`);
      }
      return { action: command, id: args[0]! };
    }
    case "grants":
      if (args.length > 1) throw new SandError("invalid", 'use "sand grants [<sandbox>]"');
      return args[0] ? { action: "grants", sandbox: args[0] } : { action: "grants" };
    case "revoke":
      if (args.length !== 1 || !GRANT_ID.test(args[0]!)) {
        throw new SandError("invalid", 'use "sand revoke <grant ID>"; the ID is grt_ and 24 hexadecimal characters (see "sand grants")');
      }
      return { action: "revoke", id: args[0]! };
    case "git-failures": {
      if (args.length > 1) throw new SandError("invalid", 'use "sand git-failures [<request ID> | <sandbox ID>] [--all]"');
      const arg = args[0];
      const all = options.all === true;
      if (!arg) return { action: "failures", all };
      return /^git_[0-9a-f]{32}$/.test(arg) ? { action: "failures", request: arg, all } : { action: "failures", sandbox: arg, all };
    }
  }
}

/** Run one command. */
export async function gitAccessCommand(
  client: GitAccessClient,
  command: GitAccessCommand,
  args: string[],
  options: { json?: boolean; all?: boolean; now?: number } = {},
  out: (line: string) => void = console.log,
): Promise<number> {
  const parsed = parseGitAccess(command, args, options);
  const now = options.now ?? Date.now();
  switch (parsed.action) {
    case "failures": {
      const failures = await client.gitFailures({
        ...(parsed.request ? { request: parsed.request } : {}), ...(parsed.sandbox ? { sandbox: parsed.sandbox } : {}), all: parsed.all,
      });
      if (options.json) out(JSON.stringify({ failures }, null, 2));
      else out(failureTable(failures));
      return 0;
    }
    case "list": {
      const requests = await client.gitAccessRequests(parsed.all ? "all" : "open");
      if (options.json) out(JSON.stringify({ requests }, null, 2));
      else out(requestTable(requests, now));
      return 0;
    }
    case "approve":
    case "deny": {
      const answer = await client.decideGitAccess(parsed.id, parsed.action);
      if (options.json) out(JSON.stringify(answer, null, 2));
      else if (answer.grant) out(`Approved ${answer.request.access} access to ${answer.request.repo} for the sandbox ${answer.request.sandboxId} until ${day(answer.grant.expiresAt)} (grant ${answer.grant.id}). Tell the agent to run the Git command again.`);
      else out(`Denied ${answer.request.access} access to ${answer.request.repo} for the sandbox ${answer.request.sandboxId}.`);
      return 0;
    }
    case "grants": {
      const grants = await client.gitGrants(parsed.sandbox);
      if (options.json) out(JSON.stringify({ grants }, null, 2));
      else out(grantTable(grants));
      return 0;
    }
    case "revoke": {
      const grant = await client.revokeGitGrant(parsed.id);
      if (options.json) out(JSON.stringify({ grant }, null, 2));
      else out(`Revoked ${grant.access} access to ${grant.repo} for the sandbox ${grant.sandboxId ?? "(each sandbox)"}. It applies at the next Git request.`);
      return 0;
    }
  }
}

function table(headers: string[], rows: string[][], empty: string): string {
  if (rows.length === 0) return `${headers.join("  ")}\n${empty}`;
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map((row) => row[i]!.length)));
  return [headers, ...rows].map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

export function requestTable(requests: GitAccessRequestView[], now: number): string {
  return table(
    ["ID", "SANDBOX", "REPOSITORY", "ACCESS", "STATUS", "AGE"],
    requests.map((request) => [request.id, request.sandboxId, request.repo, request.access, request.status, age(now - Date.parse(request.createdAt))]),
    "(no open requests)",
  );
}

export function failureTable(failures: GitFailureView[]): string {
  const upstream = (failure: GitFailureView) =>
    failure.upstream ? [String(failure.upstream.status), failure.upstream.code, ...Object.entries(failure.upstream.ids).map(([name, value]) => `${name}=${value}`)].filter(Boolean).join(" ") : "-";
  return table(
    ["TIME (UTC)", "REQUEST", "SANDBOX", "REPOSITORY", "STAGE", "REASON", "REFRESH", "GIT HOST"],
    failures.map((failure) => [
      failure.at.slice(0, 19).replace("T", " "), failure.requestId, failure.sandboxId ?? "-", failure.repository ?? "-",
      failure.stage, failure.reason, failure.refresh ?? "-", upstream(failure),
    ]),
    "(no failed Git requests)",
  );
}

export function grantTable(grants: GitGrantView[]): string {
  return table(
    ["ID", "SANDBOX", "REPOSITORY", "ACCESS", "VIA", "EXPIRES"],
    grants.map((grant) => [grant.id, grant.sandboxId ?? "(each)", grant.repo, grant.access, grant.via, day(grant.expiresAt)]),
    "(no Git grants)",
  );
}

function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}
