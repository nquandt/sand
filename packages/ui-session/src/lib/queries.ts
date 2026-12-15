// The queries of the data layer (TanStack Query): one factory for each resource, with its key (lib/query-keys.ts)
// and its read. The app's route loaders call `ensureQueryData` with the same factories, and the views call `useQuery`.
// The app owns the one QueryClient (staleTime 30 s, refetch on window focus) and its persistence.
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { SandApi, SessionFilter } from "@sand/client-core/api.ts";
import { mergeActivity, type ActivityEvent } from "@sand/client-core/activity.ts";
import { queryKeys } from "./query-keys.ts";
import { applyToCachedSession, nextLoad, patchSessionList, summaryPatchOf, type CachedSession } from "./transcript-cache.ts";
import type { SessionSummary, StreamEvent } from "@sand/client-core/types.ts";

export { queryKeys };

export const sessionsQuery = (api: SandApi, filter: SessionFilter = {}) => queryOptions({
  queryKey: queryKeys.sessions(filter),
  queryFn: () => api.listSessions(filter),
});

/**
 * The snapshot of a session (with its transcript). The stream keeps it current (`writeStreamEvent`), thus it does not
 * go stale and a focus does not load it again: the page subscribes after its `lastSeq` and gets only the new events.
 * A resync of the stream loads it again (`refetchQueries`). Null: no such session.
 */
export const sessionQuery = (api: SandApi, id: string) => queryOptions({
  queryKey: queryKeys.session(id),
  queryFn: async (): Promise<CachedSession | null> => {
    const snapshot = await api.getSession(id);
    return snapshot ? { snapshot, load: nextLoad() } : null;
  },
  staleTime: Infinity,
  refetchOnWindowFocus: false,
});

export const searchQuery = (api: SandApi, query: string) => queryOptions({
  queryKey: queryKeys.search(query),
  queryFn: () => api.searchTranscripts(query),
  enabled: query.trim().length >= 2,
});

export const backendsQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.backends(), queryFn: () => api.listBackends() });
export const projectsQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.projects(), queryFn: () => api.listProjects() });
export const sandboxesQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.sandboxes(), queryFn: () => api.getSandboxes() });
export const modelsQuery = (api: SandApi, harness: string) => queryOptions({ queryKey: queryKeys.models(harness), queryFn: () => api.listModels(harness) });
export const harnessesQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.harnesses(), queryFn: () => api.listHarnesses() });
export const repositoriesQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.repositories(), queryFn: () => api.listRepositories() });
export const repositoryCheckQuery = (api: SandApi, repo: string) => queryOptions({ queryKey: queryKeys.repositoryCheck(repo), queryFn: () => api.checkRepository(repo) });
export const computersQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.computers(), queryFn: () => api.listComputers() });
export const accountQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.account(), queryFn: () => api.getAccount() });
export const loginsQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.logins(), queryFn: () => api.listLogins() });
export const servicesQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.services(), queryFn: () => api.listServices() });
export const notifyQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.notify(), queryFn: () => api.getNotifySettings() });
export const usersQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.users(), queryFn: () => api.listUsers() });
export const releaseQuery = (api: SandApi) => queryOptions({ queryKey: queryKeys.release(), queryFn: () => api.getRelease() });

/** The rows of the activity timeline of a sandbox, and the cursor of the next request. */
export interface ActivityState { events: ActivityEvent[]; next: number }

/** The activity of a sandbox: each fetch asks only for the rows after the cursor of the cached rows, and merges them. */
export const activityQuery = (api: SandApi, sandboxId: string) => queryOptions({
  queryKey: queryKeys.activity(sandboxId),
  queryFn: async ({ client, queryKey }): Promise<ActivityState> => {
    const have = client.getQueryData<ActivityState>(queryKey);
    const page = await api.getSandboxActivity(sandboxId, have?.next ?? 0);
    return { events: mergeActivity(have?.events ?? [], page.events), next: page.next };
  },
});

/**
 * One event of the session stream into the cache: the cached snapshot of the session, and its row in each cached
 * session list (status, attention, backend). Thus the lists and the open page agree, and a later visit starts from here.
 */
export function writeStreamEvent(client: QueryClient, sessionId: string, event: StreamEvent): void {
  if (event.type === "draft" || event.type === "resync") return;
  const key = queryKeys.session(sessionId);
  const cached = client.getQueryData<CachedSession | null>(key);
  const next = applyToCachedSession(cached, event);
  if (next !== cached) client.setQueryData(key, next);
  const patch = summaryPatchOf(event);
  if (!patch) return;
  for (const [listKey, list] of client.getQueriesData<SessionSummary[]>({ queryKey: queryKeys.sessionLists() })) {
    const changed = patchSessionList(list, sessionId, patch);
    if (changed !== list) client.setQueryData(listKey, changed);
  }
}
