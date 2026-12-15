// What the cache in IndexedDB keeps (docs/web.md, "The data layer"). No React and no browser code: a test imports it.
import type { QueryRoot } from "@sand/ui-session/lib/query-keys.ts";

/** A persisted cache older than this is dropped at the start. */
export const MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * The query roots that the cache keeps between two visits. Not kept: the logins and the Teams settings (they name the
 * sign-ins of the person; no response has a token, but they stay out), the users of the control plane (administrators),
 * the transcript search, the repository checks, and the activity rows (they change each few seconds).
 * No mutation is kept: a ticket (a CLI download, a device code of a login) comes only from a mutation.
 */
export const PERSISTED_ROOTS: ReadonlySet<QueryRoot> = new Set<QueryRoot>([
  "sessions", "session", "backends", "projects", "sandboxes", "models", "harnesses", "repositories", "computers",
  "account", "services", "release",
]);

/** The part of a query that the filter reads. */
export interface PersistCandidate {
  queryKey: readonly unknown[];
  state: { status: "pending" | "error" | "success" };
}

/** Keep a query that loaded with success and whose root is in `PERSISTED_ROOTS`. */
export function shouldPersistQuery(query: PersistCandidate): boolean {
  const root = query.queryKey[0];
  return query.state.status === "success" && typeof root === "string" && PERSISTED_ROOTS.has(root as QueryRoot);
}

/** The buster of the persisted cache: another app version or another person drops it. */
export function cacheBuster(version: string, user: string): string {
  return `${version}:${user}`;
}

/**
 * The person of an access token: the `oid` claim, else `sub`. The token is not kept; only the ID goes into the buster.
 * Not a JWT (a local test token): "local".
 */
export function userOfToken(token: string | null): string {
  if (!token) return "anonymous";
  const part = token.split(".")[1];
  if (!part) return "local";
  try {
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const claims = JSON.parse(json) as { oid?: unknown; sub?: unknown };
    const id = typeof claims.oid === "string" ? claims.oid : typeof claims.sub === "string" ? claims.sub : null;
    return id ?? "local";
  } catch {
    return "local";
  }
}
