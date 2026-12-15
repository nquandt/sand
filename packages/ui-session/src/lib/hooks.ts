import { useEffect, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionFilter } from "@sand/client-core/api.ts";
import { useSandApi } from "../context.tsx";
import type { SearchHit, SessionSummary } from "@sand/client-core/types.ts";
import { queryKeys, searchQuery, sessionsQuery } from "./queries.ts";

/**
 * The session list (a query). A cached list shows at once; the list stream (`subscribeList`) marks the lists stale
 * when a row changes, and the shown lists load again. `error`: the last load failed.
 */
export function useSessions(filter: SessionFilter): { list: SessionSummary[] | undefined; error: string | null } {
  const api = useSandApi();
  const client = useQueryClient();
  // A change of the filter keeps the rows of the last filter until the new rows come.
  const query = useQuery({ ...sessionsQuery(api, filter), placeholderData: keepPreviousData });
  const labels = JSON.stringify(filter.labels ?? {});
  useEffect(() => api.subscribeList(() => void client.invalidateQueries({ queryKey: queryKeys.sessionLists() }), filter.labels ? { labels: filter.labels } : {}),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [api, client, labels]);
  return { list: query.data, error: query.error ? query.error.message : null };
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): T | undefined {
  const [v, setV] = useState<T>();
  useEffect(() => {
    let live = true;
    void fn().then((x) => { if (live) setV(x); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return v;
}

/** The value, 200 ms after its last change. */
export function useDebounced<T>(value: T, ms = 200): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** The transcript search (a query), 200 ms after the last key. The hits of the last search stay until the next come. */
export function useSearch(q: string): { hits: SearchHit[]; loading: boolean } {
  const api = useSandApi();
  const typed = q.trim();
  const settled = useDebounced(typed);
  const query = useQuery({ ...searchQuery(api, settled), placeholderData: keepPreviousData });
  if (typed.length < 2) return { hits: [], loading: false };
  const loading = settled !== typed || (query.isFetching && (query.isPlaceholderData || query.data === undefined));
  return { hits: query.isError ? [] : query.data ?? [], loading };
}

/** A clock that ticks each 30 seconds, for relative times. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}
