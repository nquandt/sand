// The query keys of the data layer (TanStack Query). One key root for each resource; a key builder gives the full key.
// No React and no client code: the tests of the repository import this file directly.
import type { SessionFilter } from "@sand/client-core/api.ts";

/** The filter part of a list key: each field always there, thus two equal filters give one key. */
export interface SessionListKey {
  backend: string | null;
  project: string | null;
  archived: boolean;
  /** The label filter as sorted "key=value" texts. */
  labels: string[];
}

export function sessionListKey(filter: SessionFilter = {}): SessionListKey {
  return {
    backend: filter.backend || null,
    project: filter.project || null,
    archived: filter.archived === true,
    labels: Object.entries(filter.labels ?? {}).map(([key, value]) => `${key}=${value}`).sort(),
  };
}

export const queryKeys = {
  /** All session lists, for each filter. */
  sessionLists: () => ["sessions"] as const,
  sessions: (filter: SessionFilter = {}) => ["sessions", sessionListKey(filter)] as const,
  /** All session snapshots (the transcript of a session is in its snapshot). */
  sessionSnapshots: () => ["session"] as const,
  session: (id: string) => ["session", id] as const,
  search: (query: string) => ["search", query.trim()] as const,
  backends: () => ["backends"] as const,
  projects: () => ["projects"] as const,
  sandboxes: () => ["sandboxes"] as const,
  activity: (sandboxId: string) => ["activity", sandboxId] as const,
  models: (harness: string) => ["models", harness] as const,
  harnesses: () => ["harnesses"] as const,
  repositories: () => ["repositories"] as const,
  repositoryCheck: (repo: string) => ["repository-check", repo.trim()] as const,
  computers: () => ["computers"] as const,
  account: () => ["account"] as const,
  logins: () => ["logins"] as const,
  services: () => ["services"] as const,
  notify: () => ["notify"] as const,
  users: () => ["users"] as const,
  release: () => ["release"] as const,
};

export type QueryRoot = ReturnType<(typeof queryKeys)[keyof typeof queryKeys]>[0];
