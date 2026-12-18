// The session page: status, open requests at the top, the transcript, and the composer.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { Archive, ArchiveRestore, ArrowRightLeft, Check, CircleStop, Cloud, Container, Ellipsis, Info, Pause, PanelRight, PanelRightClose, Play, RotateCcw, SquareTerminal, X } from "lucide-react";
import { api } from "@/api.ts";
import type { Backend, SessionSnapshot } from "@sand/client-core/types.ts";
import { useNow } from "@sand/ui-session/lib/hooks.ts";
import { backendsQuery, modelsQuery, queryKeys, sessionQuery } from "@sand/ui-session/lib/queries.ts";
import { archiveSessionMutation, sessionCommandMutation, startBridgeMutation, type SessionCommand } from "@sand/ui-session/lib/mutations.ts";
import { loadedThisPage, type CachedSession } from "@sand/ui-session/lib/transcript-cache.ts";
import { chatApi } from "@/data/chat.ts";
import { SessionConversation, useSessionStore } from "@sand/ui-session/components/session-chat.tsx";
import { useWide } from "@/lib/media.ts";
import { cn, fmtTokens, relTime } from "@sand/ui-session/lib/utils.ts";
import { PageHeader } from "@/components/shell.tsx";
import { BackendLabel, StatusBadge } from "@sand/ui-session/components/status.tsx";
import { EmptyState, ErrorState, LoadingState } from "@sand/ui-session/components/app-state.tsx";
import { Button } from "@sand/ui-session/components/ui/button.tsx";
import { Menu, MenuItem, MenuLabel } from "@sand/ui-session/components/ui/menu.tsx";
import { DENSITIES, useDensity } from "@sand/ui-session/lib/density.ts";
import { Sheet } from "@sand/ui-session/components/ui/sheet.tsx";
import { PanelSheet, SidePanel, usePaneSnapshot, PANES } from "@sand/ui-session/components/panel.tsx";
import { usageRows } from "@sand/client-core/usage.ts";
import { availablePanes, panelOpen, parsePrefs, type PanelPrefs } from "@sand/client-core/panel.ts";
import { TerminalView } from "./terminal.tsx";
import { useWorkspace } from "@/components/workspace.tsx";

/** The fields of the cached session that the page itself reads; a stream event that changes none of them does not render the page. */
const head = (cached: CachedSession | null) => cached && {
  load: cached.load, mode: cached.snapshot.session.mode, sandboxId: cached.snapshot.session.sandboxId,
  title: cached.snapshot.session.title, backend: cached.snapshot.session.backend,
};

/**
 * The cached snapshot of a session, for a store: read from the cache once for each full load (`load`). The stream
 * writes each event into the cache and into the store; a new store comes only with a new full load (a resync).
 * A snapshot from the persisted cache (an earlier page load) shows at once and loads again in the background: the
 * client needs the full load for the state of its stream.
 */
function useCachedSnapshot(id: string): { query: UseQueryResult<ReturnType<typeof head>>; snapshot: SessionSnapshot | null; resync: () => void } {
  const client = useQueryClient();
  const options = sessionQuery(api, id);
  const query = useQuery({ ...options, select: head });
  const load = query.data?.load;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const snapshot = useMemo(() => client.getQueryData(options.queryKey)?.snapshot ?? null, [client, id, load]);
  useEffect(() => {
    const cached = client.getQueryData(options.queryKey);
    if (cached && !loadedThisPage(cached)) void client.refetchQueries({ queryKey: options.queryKey, exact: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, id]);
  const resync = useCallback(() => void client.refetchQueries({ queryKey: queryKeys.session(id), exact: true }), [client, id]);
  return { query, snapshot, resync };
}

export function SessionPage() {
  const { id } = useParams({ from: "/s/$id" });
  const { item } = useSearch({ from: "/s/$id" });
  const { query, snapshot, resync } = useCachedSnapshot(id);
  const s = query.data;
  if (query.isError && !s) return <div className="p-6 text-sm"><ErrorState className="text-sm">The session did not load: {query.error.message}. <Link to="/" className="underline">Back to the list</Link></ErrorState></div>;
  if (query.isPending) return <LoadingState label="Loading…" className="flex h-full items-center justify-center" />;
  if (!s || !snapshot) return <EmptyState className="p-6 text-left text-sm text-foreground">No session with the ID <code>{id}</code>. <Link to="/" className="underline">Back to the list</Link></EmptyState>;
  if (s.mode === "terminal") {
    if (!s.sandboxId) return <EmptyState className="p-6 text-left text-sm text-foreground">This terminal session has no sandbox now. <Link to="/" className="underline">Back to the list</Link></EmptyState>;
    return <TerminalView title={s.title} sandboxId={s.sandboxId} command="agent" sub={<BackendLabel backend={s.backend} />} />;
  }
  return <SessionWorkspace key={id} snap={snapshot} focusId={item} onResync={resync} />;
}

function SessionWorkspace({ snap, focusId, onResync }: { snap: SessionSnapshot; focusId?: string; onResync: () => void }) {
  const { splitId, closeSplit } = useWorkspace();
  const wide = useWide();
  const id = snap.session.id;
  const splitSessionId = wide && splitId !== id ? splitId : undefined;
  return (
    <div className="flex h-full min-h-0 divide-x divide-border">
      <div className={splitSessionId ? "min-h-0 min-w-0 basis-1/2" : "min-h-0 min-w-0 flex-1"}>
        <SessionView snap={snap} focusId={focusId} onResync={onResync} />
      </div>
      {splitSessionId && (
        <aside className="flex min-h-0 min-w-0 basis-1/2 flex-col" data-testid="split-pane">
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-border px-3 text-xs text-muted-foreground">
            <span>Side by side</span>
            <Button variant="ghost" size="iconSm" onClick={closeSplit} aria-label="Close side-by-side pane"><X /></Button>
          </div>
          <div className="min-h-0 flex-1"><SplitSessionPane key={splitSessionId} id={splitSessionId} /></div>
        </aside>
      )}
    </div>
  );
}

function SplitSessionPane({ id }: { id: string }) {
  const { query, snapshot, resync } = useCachedSnapshot(id);
  if (query.isError && !query.data) return <div className="p-4 text-sm"><ErrorState>Could not load the split session: {query.error.message}</ErrorState></div>;
  if (query.isPending) return <LoadingState label="Loading…" className="flex h-full items-center justify-center" />;
  if (!query.data || !snapshot) return <EmptyState className="p-4 text-sm">This session is no longer available.</EmptyState>;
  if (query.data.mode === "terminal") return <EmptyState className="p-4 text-sm">Terminal sessions cannot be opened side by side.</EmptyState>;
  return <SessionView key={id} snap={snapshot} onResync={resync} embedded />;
}
function SessionView({ snap, focusId, onResync, embedded = false }: { snap: SessionSnapshot; focusId?: string; onResync: () => void; embedded?: boolean }) {
  const store = useSessionStore(snap, chatApi, onResync);
  const id = snap.session.id;
  const navigate = useNavigate();
  const wide = useWide();
  const now = useNow(5_000);
  /** A chat session that stays in "starting" this long has no bridge: show a retry. */
  const stuck = now - store.session.updatedAt > STUCK_MS;
  const backends = useQuery(backendsQuery(api)).data;
  const models = useQuery(modelsQuery(api, snap.session.harness)).data;
  const command = useMutation(sessionCommandMutation(api));
  const archive = useMutation(archiveSessionMutation(api));
  const run = (action: SessionCommand) => command.mutate({ id, ...action });
  const [moveOpen, setMoveOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [density, setDensity] = useDensity();
  const s = store.session;
  const caps = new Set(s.capabilities);
  const ended = s.status === "archived";
  const running = s.status === "running" || s.status === "starting";
  const canPause = !ended && s.status !== "paused" && s.status !== "moving";
  const canMove = !ended && s.status !== "moving";
  const paneSnap = usePaneSnapshot(store);
  const [prefs, setPrefs] = useState<PanelPrefs>(readPrefs);
  const [sheetOpen, setSheetOpen] = useState(false);
  const savePrefs = useCallback((patch: PanelPrefs) => setPrefs((p) => { const n = { ...p, ...patch }; writePrefs(n); return n; }), []);
  const hasPanes = availablePanes(PANES, paneSnap).length > 0;
  const panelShown = !embedded && hasPanes && (wide ? panelOpen(prefs, paneSnap.todo !== undefined) : sheetOpen);
  useEffect(() => { if (wide) setSheetOpen(false); }, [wide]);
  const togglePanel = () => (wide ? savePrefs({ open: !panelShown }) : setSheetOpen((o) => !o));
  /** From the transcript: select the pane and show the panel. */
  const openPane = useCallback((paneId: string) => { if (wide) savePrefs({ tab: paneId, open: true }); else { savePrefs({ tab: paneId }); setSheetOpen(true); } }, [savePrefs, wide]);
  const showItem = (itemId?: string) => itemId && void navigate({ to: "/s/$id", params: { id }, search: { item: itemId }, replace: true });

  const sub = (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 truncate font-mono">{s.repos.join(", ")}{s.branch ? ` @ ${s.branch}` : ""}</span>
      <span className="shrink-0">· {s.harnessLabel}</span>
      <span className="hidden shrink-0 items-center gap-1.5 sm:flex"><span>·</span><BackendLabel backend={s.backend} /></span>
      {s.savedAt ? <span className="hidden shrink-0 md:inline" title={new Date(s.savedAt).toLocaleString()}>· saved {relTime(s.savedAt, now)} ago</span> : null}
    </span>
  );

  const actions = (
    <>
      <StatusBadge status={s.status} attention={s.attention} className="mr-1" />
      {running && !ended && (
        <Button size="sm" variant="outline" onClick={() => run({ action: "interrupt" })} className="text-danger" aria-label="Interrupt">
          <CircleStop />{wide && "Interrupt"}
        </Button>
      )}
      {wide && canPause && <Button size="sm" variant="ghost" onClick={() => run({ action: "pause" })}><Pause />Pause</Button>}
      {wide && canMove && <Button size="sm" variant="ghost" onClick={() => setMoveOpen(true)}><ArrowRightLeft />Move</Button>}
      {hasPanes && !embedded && (
        <Button variant="ghost" size="icon" onClick={togglePanel} aria-label={panelShown ? "Hide the side panel" : "Show the side panel"} aria-pressed={panelShown} title="Todos and context">
          {panelShown && wide ? <PanelRightClose /> : <PanelRight />}
        </Button>
      )}
      <Menu className="w-72 max-w-[calc(100vw-1rem)]" trigger={({ toggle }) => <Button variant="ghost" size="icon" aria-label="More actions" onClick={toggle}><Ellipsis /></Button>}>
        {(close) => (
          <>
            {!wide && canPause && <MenuItem onClick={() => { close(); run({ action: "pause" }); }}><Pause />Pause</MenuItem>}
            {!wide && canMove && <MenuItem onClick={() => { close(); setMoveOpen(true); }}><ArrowRightLeft />Move to another backend</MenuItem>}
            {!ended && s.sandboxId && <MenuItem onClick={() => { close(); void navigate({ to: "/s/$id/terminal", params: { id }, search: { command: "shell" } }); }}><SquareTerminal />Open a shell on the sandbox</MenuItem>}
            <MenuItem onClick={() => { close(); setInfoOpen(true); }}><Info />Details and usage</MenuItem>
            <div className="my-1 h-px bg-border" />
            <MenuLabel>Transcript</MenuLabel>
            {DENSITIES.map((d) => (
              <MenuItem key={d.value} onClick={() => { close(); setDensity(d.value); }}>
                <Check className={cn(density !== d.value && "invisible")} />
                <span className="flex min-w-0 flex-col"><span>{d.label}</span><span className="text-[11px] text-muted-foreground">{d.hint}</span></span>
              </MenuItem>
            ))}
            <div className="my-1 h-px bg-border" />
            <MenuItem onClick={() => { close(); archive.mutate({ id, archived: !ended }, { onError: (e) => window.alert(e.message) }); }}>{ended ? <ArchiveRestore /> : <Archive />}{ended ? "Restore" : "Archive"}</MenuItem>
          </>
        )}
      </Menu>
    </>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader back={!embedded} title={s.title} sub={sub} actions={actions} />
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
        {ended && (
          <div className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-2 text-xs">
            <Archive className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex-1">This session ended {relTime(s.archivedAt ?? s.updatedAt, now)} ago. It is read-only.</span>
            {caps.has("session.resume") && <Button size="sm" variant="default" onClick={() => run({ action: "resume" })}><RotateCcw />Resume</Button>}
          </div>
        )}
        {s.status === "paused" && (
          <Banner icon={<Pause className="size-4" />}>Paused. The session has no sandbox. A prompt starts a new one.</Banner>
        )}
        {s.status === "moving" && (
          <Banner icon={<ArrowRightLeft className="size-4 animate-pulse" />}>Moving to another backend. The agent continues after the move.</Banner>
        )}
        {s.status === "starting" && (s.mode !== "chat" || !stuck) && (
          <Banner icon={<Play className="size-4" />}>
            The sandbox is starting.
            {s.sandboxId && <> <button type="button" className="font-medium underline underline-offset-2" onClick={() => openPane("activity")} data-testid="show-activity">Show the steps</button></>}
          </Banner>
        )}
        {s.status === "starting" && s.mode === "chat" && stuck && <BridgeRetry id={id} />}
        <SessionConversation store={store} api={chatApi} models={models?.models ?? []} focusId={focusId}
          onOpenPane={hasPanes ? openPane : undefined} onShowItem={showItem} />
        </div>
        {panelShown && wide && (
          <aside className="w-80 shrink-0 border-l border-border" data-testid="side-panel">
            <SidePanel snapshot={paneSnap} selected={prefs.tab} onSelect={(tab) => savePrefs({ tab })} onClose={() => savePrefs({ open: false })} />
          </aside>
        )}
      </div>
      {panelShown && !wide && (
        <PanelSheet onClose={() => setSheetOpen(false)}>
          <SidePanel modal snapshot={paneSnap} selected={prefs.tab} onSelect={(tab) => savePrefs({ tab })} onClose={() => setSheetOpen(false)} />
        </PanelSheet>
      )}
      <MoveSheet open={moveOpen} onClose={() => setMoveOpen(false)} current={s.backend} backends={backends ?? []}
        onMove={(b) => { setMoveOpen(false); run({ action: "move", backend: b }); }} />
      <Sheet open={infoOpen} onClose={() => setInfoOpen(false)} title="Details and usage">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
          <dt className="text-muted-foreground">Project</dt><dd>{s.project.name}</dd>
          <dt className="text-muted-foreground">Repositories</dt><dd className="font-mono">{s.repos.join(", ")}</dd>
          <dt className="text-muted-foreground">Harness</dt><dd>{s.harnessLabel}{s.config.model ? ` · ${s.config.model}` : ""}</dd>
          <dt className="text-muted-foreground">Backend</dt><dd><BackendLabel backend={s.backend} /></dd>
          {caps.has("usage.tokens") && <><dt className="text-muted-foreground">Tokens</dt><dd>{usageRows(store.usage).map(([label, text]) => label + ": " + text).join(" · ")}</dd></>}
          {caps.has("usage.context") && <><dt className="text-muted-foreground">Context</dt><dd>{fmtTokens(store.usage.contextUsed ?? 0)} / {fmtTokens(store.usage.contextSize ?? 0)}</dd></>}
          <dt className="text-muted-foreground">Capabilities</dt><dd className="font-mono text-[11px] leading-4 text-muted-foreground">{s.capabilities.join(" ") || "none"}</dd>
          <dt className="text-muted-foreground">Started</dt><dd>{new Date(s.createdAt).toLocaleString()}</dd>
          <dt className="text-muted-foreground">Saved</dt><dd>{s.savedAt ? new Date(s.savedAt).toLocaleString() : "Not yet"}</dd>
        </dl>
      </Sheet>
    </div>
  );
}

const PREFS_KEY = "sand.sidePanel";
function readPrefs(): PanelPrefs {
  try { return parsePrefs(localStorage.getItem(PREFS_KEY)); } catch { return {}; }
}
function writePrefs(p: PanelPrefs) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch { /* no storage: the choice lasts until the page closes */ }
}

/** The time after which a chat session in "starting" gets the button "Start the agent again". */
const STUCK_MS = 30_000;

/** The chat bridge did not connect. POST /v1/sessions/{id}/bridge starts it again; it does nothing when the bridge runs. */
function BridgeRetry({ id }: { id: string }) {
  const bridge = useMutation(startBridgeMutation(api));
  const busy = bridge.isPending;
  const message = bridge.error ? bridge.error.message
    : !bridge.data ? undefined
    : bridge.data.state === "failed" ? bridge.data.message
    : bridge.data.state === "running" ? "The agent runs. It connects in some seconds." : "The agent started. It connects in some seconds.";
  const retry = () => bridge.mutate(id);
  return (
    <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted px-3 py-2 text-xs">
      <Play className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex-1">{message ?? "The agent did not connect. The chat bridge in the sandbox does not run."}</span>
      <Button size="sm" variant="default" disabled={busy} onClick={retry}><RotateCcw />{busy ? "Starting…" : "Start the agent again"}</Button>
    </div>
  );
}

function Banner({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return <div className="flex shrink-0 items-center gap-2 border-b border-border bg-info-bg px-3 py-1.5 text-xs text-info">{icon}<span>{children}</span></div>;
}

function MoveSheet({ open, onClose, current, backends, onMove }: { open: boolean; onClose: () => void; current: Backend; backends: Backend[]; onMove: (id: string) => void }) {
  const [sel, setSel] = useState<string>();
  return (
    <Sheet open={open} onClose={onClose} title="Move the session">
      <p className="mb-3 text-xs text-muted-foreground">sand makes a checkpoint, stops this sandbox, and resumes the session on the new backend. A running turn stops first.</p>
      <div className="space-y-1.5">
        {backends.map((b) => {
          const Icon = b.kind === "azure" ? Cloud : Container;
          const disabled = b.id === current.id || b.state === "offline";
          return (
            <button key={b.id} disabled={disabled} onClick={() => setSel(b.id)}
              className={cn("flex w-full items-center gap-2.5 rounded-md border px-2.5 py-2 text-left text-[13px] disabled:opacity-50", sel === b.id ? "border-ring ring-1 ring-ring" : "border-border hover:bg-accent")}>
              <Icon className="size-4 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="font-medium">{b.kind === "azure" ? "Azure" : "Docker"} · {b.label}</div>
                <div className="truncate text-[11px] text-muted-foreground">{b.id === current.id ? "The current backend" : b.state === "offline" ? "Offline" : b.detail}</div>
              </div>
            </button>
          );
        })}
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="default" disabled={!sel} onClick={() => sel && onMove(sel)}>Move</Button>
      </div>
    </Sheet>
  );
}
