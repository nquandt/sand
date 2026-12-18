import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { sessionQuery, sessionsQuery } from "@sand/ui-session/lib/queries.ts";
import { Columns2, X } from "lucide-react";
import { api } from "@/api.ts";
import { useWide } from "@/lib/media.ts";

const STORAGE_KEY = "sand.workspace";

interface WorkspaceState {
  tabs: string[];
  splitId?: string;
  splitSession: (id: string) => void;
  closeSplit: () => void;
  closeTab: (id: string) => void;
}

const WorkspaceContext = createContext<WorkspaceState | null>(null);

function readWorkspace(): { tabs: string[]; splitId?: string } {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (!value || typeof value !== "object") return { tabs: [] };
    const record = value as { tabs?: unknown; splitId?: unknown };
    const tabs = Array.isArray(record.tabs) ? [...new Set(record.tabs.filter((id): id is string => typeof id === "string" && id.length > 0))] : [];
    const splitId = typeof record.splitId === "string" && tabs.includes(record.splitId) ? record.splitId : undefined;
    return { tabs, splitId };
  } catch {
    return { tabs: [] };
  }
}

export function WorkspaceProvider({ currentId, children }: { currentId?: string; children: ReactNode }) {
  const [stored, setStored] = useState(readWorkspace);
  useEffect(() => {
    if (currentId) setStored((current) => current.tabs.includes(currentId) ? current : { ...current, tabs: [...current.tabs, currentId] });
  }, [currentId]);
  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(stored)); } catch { /* The workspace lasts until this page closes. */ }
  }, [stored]);

  const splitSession = useCallback((id: string) => {
    setStored((current) => ({ ...current, splitId: id }));
  }, []);
  const closeSplit = useCallback(() => {
    setStored((current) => ({ ...current, splitId: undefined }));
  }, []);
  const closeTab = useCallback((id: string) => {
    setStored((current) => ({
      tabs: current.tabs.filter((tab) => tab !== id),
      splitId: current.splitId === id ? undefined : current.splitId,
    }));
  }, []);
  const value = useMemo(() => ({ ...stored, splitSession, closeSplit, closeTab }), [stored, splitSession, closeSplit, closeTab]);
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceState {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return value;
}

export function WorkspaceTabs({ currentId }: { currentId: string }) {
  const { tabs, splitId, splitSession, closeTab } = useWorkspace();
  const navigate = useNavigate();
  const wide = useWide();
  const client = useQueryClient();
  // The titles come from the cached session list. With no list, a tab shows the short session ID.
  const sessions = useQuery(sessionsQuery(api)).data;
  const titles = useMemo(() => Object.fromEntries((sessions ?? []).map((session) => [session.id, session.title])), [sessions]);
  /** A hover or a focus of a tab loads its session before the click. */
  const prefetch = (id: string) => void client.prefetchQuery(sessionQuery(api, id));

  const close = (id: string) => {
    const remaining = tabs.filter((tab) => tab !== id);
    closeTab(id);
    if (currentId === id) {
      const next = remaining.at(-1);
      if (next) void navigate({ to: "/s/$id", params: { id: next } });
      else void navigate({ to: "/" });
    }
  };

  // On a phone, one tab is the page itself: the strip only takes the room of the transcript.
  if (!wide && tabs.length <= 1) return null;
  return (
    <nav className="flex h-10 shrink-0 items-stretch gap-1 overflow-x-auto border-b border-border bg-muted/30 px-2 scrollbar-thin" aria-label="Open sessions">
      {tabs.map((id) => {
        const title = titles[id] ?? `Session ${id.slice(0, 8)}`;
        const active = id === currentId;
        const split = id === splitId;
        return (
          <div key={id} data-split={split || undefined} className={`group flex max-w-56 shrink-0 items-center border-r border-border ${active ? "bg-background text-foreground" : split ? "bg-accent/50 text-foreground" : "text-muted-foreground"}`}>
            <button type="button" aria-current={active ? "page" : undefined} onClick={() => void navigate({ to: "/s/$id", params: { id } })}
              onPointerEnter={() => prefetch(id)} onFocus={() => prefetch(id)}
              className="min-w-0 flex-1 truncate px-3 text-left text-xs hover:text-foreground" title={title}>
              {title}
            </button>
            {wide && !active && (
              <button type="button" aria-label={split ? `${title} is open to the right` : `Open ${title} to the right`} aria-pressed={split} title="Open to the right" onClick={() => splitSession(id)}
                className="flex size-7 shrink-0 items-center justify-center rounded hover:bg-accent hover:text-foreground">
                <Columns2 className="size-3.5" />
              </button>
            )}
            <button type="button" aria-label={`Close ${title}`} title="Close tab" onClick={() => close(id)}
              className="mr-1 flex size-7 shrink-0 items-center justify-center rounded hover:bg-accent hover:text-foreground">
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </nav>
  );
}
