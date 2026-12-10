import { useEffect, useState } from "react";
import type { SessionFilter } from "@sand/client-core/api.ts";
import { useSandApi } from "../context.tsx";
import type { SearchHit, SessionSummary } from "@sand/client-core/types.ts";

/** The session list. It reloads when the list stream reports a change. `error`: the last load failed. */
export function useSessions(filter: SessionFilter): { list: SessionSummary[] | undefined; error: string | null } {
  const api = useSandApi();
  const [list, setList] = useState<SessionSummary[]>();
  const [error, setError] = useState<string | null>(null);
  const key = `${filter.backend ?? ""}|${filter.project ?? ""}|${filter.archived ? 1 : 0}`;
  useEffect(() => {
    let live = true;
    const load = () => void api.listSessions(filter).then(
      (l) => { if (live) { setList(l.map((s) => ({ ...s }))); setError(null); } },
      (e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); },
    );
    load();
    const off = api.subscribeList(load);
    return () => { live = false; off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return { list, error };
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

export function useSearch(q: string): { hits: SearchHit[]; loading: boolean } {
  const api = useSandApi();
  const [state, setState] = useState<{ q: string; hits: SearchHit[] }>({ q: "", hits: [] });
  useEffect(() => {
    if (q.trim().length < 2) return;
    let live = true;
    const t = setTimeout(() => void api.searchTranscripts(q).then((hits) => { if (live) setState({ q, hits }); }), 200);
    return () => { live = false; clearTimeout(t); };
  }, [q]);
  return { hits: q.trim().length < 2 ? [] : state.hits, loading: q.trim().length >= 2 && state.q !== q };
}

/** A clock that ticks each 30 seconds, for relative times. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}
