// The main page: the session list in four groups, plus the ended sessions and the transcript search.
import { useMemo, useState } from "react";
import { AlertCircle, Archive, ArchiveRestore, Check, ChevronRight, Circle, Eye, FileText, FolderX, Hand, Loader2, MessageSquare, MoreHorizontal, Plus, Search, Settings, SquareTerminal, Trash2, Wrench, X } from "lucide-react";
import { Menu, MenuItem } from "./ui/menu.tsx";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNow, useSearch, useSessions } from "../lib/hooks.ts";
import { backendsQuery, projectsQuery } from "../lib/queries.ts";
import { archiveSessionMutation, deleteSandboxMutation } from "../lib/mutations.ts";
import { useSandUi } from "../context.tsx";
import type { SearchHit, SessionSummary } from "@sand/client-core/types.ts";
import { cn, relTime } from "../lib/utils.ts";
import { extraRepos, NO_REPO, groupDots, groupSummary, groupSessions, groupSessionsWithProjects, latestAt, TILE_COLORS, isUnnamedGroup, tileIndex, tileLetter, toneOf, type Tone, type SessionGroup, loadCollapsed, loadGroupBy, saveCollapsed, saveGroupBy, type GroupBy } from "../lib/grouping.ts";
import { groupOf, GROUPS, type Group } from "./status.tsx";
import { Button } from "./ui/button.tsx";
import { Select } from "./ui/input.tsx";
import { Logo } from "./logo.tsx";

/** The filters with no choices (`hideFilters`). */
const NONE: never[] = [];

export interface ListSearch { q?: string; backend?: string; project?: string }
export interface SessionProjectGroup { id: string; name: string; canCreate?: boolean }

/**
 * `search`: the filters and the search text (the app keeps them in the address). `onSearch`: a change of them;
 * the app writes the change to the address.
 */
export function SessionListPane({ activeId, search, wide, onSearch, projectGroups, projectEntry, headerTitle = "Sessions", fixedGroupBy, defaultGroupBy, groupByOptions, hideFilters = false, newLabel = "New", onNewProject, mobileBrand, mobileActions, showNewButton = true, sessionSupplement }: {
  activeId?: string;
  search: ListSearch;
  wide: boolean;
  onSearch: (patch: Partial<ListSearch>) => void;
  projectGroups?: readonly SessionProjectGroup[];
  projectEntry?: (project: SessionProjectGroup) => React.ReactNode;
  headerTitle?: string;
  fixedGroupBy?: GroupBy;
  defaultGroupBy?: GroupBy;
  groupByOptions?: readonly GroupBy[];
  hideFilters?: boolean;
  newLabel?: string;
  onNewProject?: (projectId: string) => void;
  mobileBrand?: React.ReactNode;
  mobileActions?: React.ReactNode;
  showNewButton?: boolean;
  sessionSupplement?: (session: SessionSummary) => React.ReactNode;
}) {
  const { api, navigate } = useSandUi();
  const now = useNow();
  // The archived sessions load only when the Archived section is open.
  const [showEnded, setShowEnded] = useState(false);
  const { list, error } = useSessions({ backend: search.backend, project: search.project, archived: showEnded });
  const backendList = useQuery({ ...backendsQuery(api), enabled: !hideFilters }).data;
  const projectList = useQuery({ ...projectsQuery(api), enabled: !hideFilters }).data;
  const backends = hideFilters ? NONE : backendList;
  const projects = hideFilters ? NONE : projectList;
  const [by, setBy] = useState<GroupBy>(() => defaultGroupBy ?? loadGroupBy());
  const manyProjects = (projects?.length ?? 0) > 1;
  // Sand falls back to repository mode for one project; an app-supplied grouping stays authoritative.
  const mode: GroupBy = fixedGroupBy ?? (by === "project" && !manyProjects && projects && !defaultGroupBy && !projectGroups ? "repo" : by);
  // The collapsed keys of the mode; they reload when the mode changes.
  const [collapsedState, setCollapsedState] = useState<{ mode: GroupBy; keys: string[] }>(() => ({ mode, keys: loadCollapsed(mode) }));
  const collapsed = collapsedState.mode === mode ? collapsedState.keys : loadCollapsed(mode);
  const chooseBy = (v: GroupBy) => { setBy(v); saveGroupBy(v); };
  const toggle = (key: string) => {
    const n = collapsed.includes(key) ? collapsed.filter((k) => k !== key) : [...collapsed, key];
    saveCollapsed(mode, n);
    setCollapsedState({ mode, keys: n });
  };
  const q = search.q ?? "";
  const { hits, loading } = useSearch(q);

  const grouped = useMemo(() => {
    const ql = q.trim().toLowerCase();
    const m = new Map<Group, SessionSummary[]>();
    for (const s of list ?? []) {
      if (ql && !`${s.title} ${s.repos.join(" ")} ${s.branch ?? ""}`.toLowerCase().includes(ql)) continue;
      const g = groupOf(s);
      m.set(g, [...(m.get(g) ?? []), s]);
    }
    return m;
  }, [list, q]);

  const searching = q.trim().length >= 2;
  const byKey = useMemo(() => {
    const ql = q.trim().toLowerCase();
    const l = (list ?? []).filter((s) => !ql || `${s.title} ${s.repos.join(" ")} ${s.branch ?? ""}`.toLowerCase().includes(ql));
    return mode === "status" ? undefined : mode === "project" && projectGroups
      ? groupSessionsWithProjects(l, projectGroups)
      : groupSessions(l, mode);
  }, [list, q, mode, projectGroups]);
  const cards: SessionGroup[] = byKey ? byKey.groups : GROUPS.filter((g) => g.id !== "ended").flatMap((g) => {
    const rows = grouped.get(g.id) ?? [];
    return rows.length ? [{ key: g.id, label: g.label, sessions: rows, waiting: rows.filter((s) => groupOf(s) === "waiting").length }] : [];
  });
  const endedRows = byKey ? byKey.ended : grouped.get("ended") ?? [];
  const endedCount = endedRows.length;
  const activeGroupKey = activeId ? cards.find((g) => g.sessions.some((s) => s.id === activeId))?.key : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 px-3">
        {!wide && (mobileBrand ?? <Logo />)}
        <h1 className="text-sm font-semibold">{headerTitle}</h1>
        <div className="ml-auto flex items-center gap-1">
          {!wide && <Button variant="ghost" size="icon" className="h-10 w-10" aria-label="Settings" onClick={() => navigate({ to: "settings" })}><Settings /></Button>}
          {!wide && mobileActions}
          {showNewButton && <Button variant="default" size="sm" onClick={() => navigate({ to: "new" })}><Plus />{newLabel}</Button>}
        </div>
      </header>

      <div className="shrink-0 space-y-2.5 px-3 pb-3">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input value={q} onChange={(e) => onSearch({ q: e.target.value })} placeholder="Search sessions and transcripts"
            aria-label="Search sessions and transcripts"
            className="h-10 w-full rounded-lg border border-transparent bg-muted pr-8 pl-8 text-[13px] placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring" />
          {q && <button aria-label="Clear search" onClick={() => onSearch({ q: undefined })} className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground"><X className="size-3.5" /></button>}
        </div>
        {!hideFilters && <div className="flex gap-2">
          <Select aria-label="Backend" className="flex-1 [&_select]:h-10 [&_select]:rounded-lg [&_select]:border-transparent [&_select]:bg-muted" value={search.backend ?? ""} onChange={(e) => onSearch({ backend: e.target.value || undefined })}>
            <option value="">All backends</option>
            {backends?.map((b) => <option key={b.id} value={b.id}>{b.kind === "azure" ? "Azure" : "Docker"} · {b.label}</option>)}
          </Select>
          <Select aria-label="Project" className="flex-1 [&_select]:h-10 [&_select]:rounded-lg [&_select]:border-transparent [&_select]:bg-muted" value={search.project ?? ""} onChange={(e) => onSearch({ project: e.target.value || undefined })}>
            <option value="">All projects</option>
            {projects?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </div>}
        {!fixedGroupBy && <div role="group" aria-label="Group by" className="flex items-center gap-1 px-0.5 pt-0.5 text-[11px] text-muted-foreground">
          <span className="mr-1">Group by</span>
          {((groupByOptions ?? ["repo", "project", "status"]) as readonly GroupBy[])
            .filter((v) => v !== "project" || groupByOptions?.includes("project") || manyProjects || (by === "project" && !projects))
            .map((v) => {
              const label = v === "repo" ? "Repository" : v === "project" ? "Project" : "Status";
              return <button key={v} type="button" aria-pressed={mode === v} onClick={() => chooseBy(v)}
                className={cn("rounded-full px-2 py-0.5", mode === v ? "bg-foreground font-medium text-background" : "hover:bg-accent")}>{label}</button>;
            })}
        </div>}
      </div>

      <div className="scrollbar-thin min-h-0 flex-1 space-y-2.5 overflow-y-auto bg-muted/40 p-3">
        {!list && error && <div role="alert" className="p-4 text-xs text-danger">The list did not load: {error}</div>}
        {!list && !error && <div className="p-4 text-xs text-muted-foreground">Loading…</div>}
        {(list || projectGroups) && cards.map((g) => {
          const project = projectGroups?.find((candidate) => candidate.id === g.key);
          const open = searching || g.key === activeGroupKey || !collapsed.includes(g.key) || Boolean(project && projectEntry);
          return (
            <Card key={g.key} g={g} open={open} locked={searching} onToggle={() => toggle(g.key)} mono={mode === "repo"} now={now}
              action={projectGroups?.some((project) => project.id === g.key && project.canCreate) && onNewProject
                ? <Button variant="ghost" size="sm" className="min-h-10 shrink-0 px-2 text-xs" onClick={() => onNewProject(g.key)}><Plus />New session</Button>
                : undefined}>
              {project && projectEntry?.(project)}
              {g.sessions.map((s) => <SessionRow key={s.id} s={s} active={s.id === activeId} now={now} hideRepo={mode === "repo"} supplement={sessionSupplement?.(s)} />)}
            </Card>
          );
        })}
        {list && cards.length === 0 && !showEnded && <div className="px-3 py-2 text-xs text-muted-foreground">No sessions.</div>}
        {list && (
          <section aria-label="Archived" className="rounded-xl bg-card p-1.5 shadow-xs ring-1 ring-border/40">
            <button onClick={() => setShowEnded((v) => !v)} aria-expanded={showEnded} className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-muted-foreground hover:bg-accent">
              <ChevronRight className={cn("size-3.5 transition-transform", showEnded && "rotate-90")} />
              Archived {showEnded && <span className="font-normal">{endedCount}</span>}
              <span className="ml-auto text-[11px] font-normal">read-only</span>
            </button>
            {showEnded && endedCount === 0 && <div className="px-3 py-2 text-xs text-muted-foreground">No archived sessions.</div>}
            {showEnded && endedRows.map((s) => <SessionRow key={s.id} s={s} active={s.id === activeId} now={now} supplement={sessionSupplement?.(s)} />)}
          </section>
        )}
        {searching && <TranscriptHits hits={hits} loading={loading} now={now} />}
      </div>
    </div>
  );
}

const TONE_TEXT: Record<Tone, string> = { warn: "text-warn", danger: "text-danger", ok: "text-ok", info: "text-info", muted: "text-muted-foreground" };
const TONE_BG: Record<Tone, string> = { warn: "bg-warn", danger: "bg-danger", ok: "bg-ok", info: "bg-info", muted: "bg-muted-foreground/40" };

/** A group as a soft card: the header toggles it. Collapsed, it shows status dots and one line of summary. */
function Card({ g, open, locked, onToggle, mono, now, action, children }: { g: SessionGroup; open: boolean; locked: boolean; onToggle: () => void; mono: boolean; now: number; action?: React.ReactNode; children: React.ReactNode }) {
  const dots = groupDots(g.sessions);
  const summary = groupSummary(g.sessions);
  const toggleButton = (
    <button onClick={locked ? undefined : onToggle} aria-expanded={open} title={locked ? "Clear the search to collapse" : undefined} className={cn("flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left", action ? "min-w-0 flex-1" : "w-full", !locked && "hover:bg-accent")}>
      {isUnnamedGroup(g.key, g.label)
        ? <span aria-hidden data-testid="group-tile-icon" className="flex size-5 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"><FolderX className="size-3.5" /></span>
        : <span aria-hidden className={cn("flex size-5 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold text-white", TILE_COLORS[tileIndex(g.label)])}>{tileLetter(g.label)}</span>}
      {g.detail
        ? <span className="flex min-w-0 flex-col">
            <span className="truncate text-[13px] font-medium">{g.label}</span>
            <span className="truncate font-mono text-[10px] text-muted-foreground" title={g.detail}>{g.detail}</span>
          </span>
        : <span className={cn("min-w-0 truncate text-[13px] font-medium", mono && g.key !== NO_REPO && "font-mono")}>{g.label}</span>}
      <span className="ml-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">{g.sessions.length > 0 ? relTime(latestAt(g.sessions), now) : ""}</span>
      <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
    </button>
  );
  return (
    <section aria-label={g.label} className="rounded-xl bg-card p-1.5 shadow-xs ring-1 ring-border/40">
      {action ? <div className="flex items-center gap-1 px-1">{toggleButton}{action}</div> : toggleButton}
      {!open && (
        <div className="flex items-center gap-2 px-2.5 pt-0 pb-2 pl-10 text-[11px] text-muted-foreground">
          <span className="flex shrink-0 items-center gap-1" aria-hidden>
            {dots.tones.map((t, i) => <span key={i} className={cn("size-1.5 rounded-full", TONE_BG[t])} />)}
            {dots.more > 0 && <span>+{dots.more}</span>}
          </span>
          <span className="truncate">{summary}</span>
        </div>
      )}
      {open && <div className="mt-1 space-y-0.5">{children}</div>}
    </section>
  );
}

function StatusIcon({ s }: { s: SessionSummary }) {
  const tone = toneOf(s);
  const cls = cn("size-3.5 shrink-0", TONE_TEXT[tone]);
  const g = groupOf(s);
  if (tone === "danger") return <AlertCircle className={cls} role="img" aria-label="Failed" />;
  if (g === "waiting") return <Hand className={cls} role="img" aria-label={s.attention === "input" ? "Question" : "Approval"} />;
  if (g === "progress") return <Loader2 className={cn(cls, "animate-spin")} role="img" aria-label="Running" />;
  if (g === "review") return <Eye className={cls} role="img" aria-label="Review" />;
  if (g === "ended") return <Check className={cls} role="img" aria-label="Ended" />;
  return <Circle className={cls} role="img" aria-label={s.status === "paused" ? "Paused" : "Idle"} />;
}

const CHIP: Record<string, string> = { approval: "Approval", input: "Question", error: "Failed" };

/**
 * A row of the list. A right-click (or the button that shows on hover) opens its menu: Archive or Restore, and
 * Delete sandbox. The hover button also archives with one click.
 */
export function SessionRow(props: { s: SessionSummary; active: boolean; now: number; hideRepo?: boolean; supplement?: React.ReactNode }) {
  const { api } = useSandUi();
  const { s } = props;
  const [open, setOpen] = useState(false);
  const archiveMutation = useMutation(archiveSessionMutation(api));
  const deleteMutation = useMutation(deleteSandboxMutation(api));
  const busy = archiveMutation.isPending || deleteMutation.isPending;
  const ended = s.status === "archived";
  const alertError = { onError: (e: Error) => window.alert(e.message) };
  const archive = () => { setOpen(false); archiveMutation.mutate({ id: s.id, archived: !ended }, alertError); };
  const remove = () => {
    if (!s.sandboxId) return;
    if (!window.confirm(`Delete the sandbox "${s.title}"? This removes its compute and its workspace. Its sessions go to Archived. You cannot undo this.`)) return;
    setOpen(false);
    deleteMutation.mutate(s.sandboxId, alertError);
  };
  return (
    <Menu open={open} onOpenChange={setOpen} align="end"
      trigger={() => (
        <div className="group relative" onContextMenu={(e) => { e.preventDefault(); setOpen(true); }}>
          <SessionRowLink {...props} />
          <button type="button" aria-label={ended ? "Restore" : "Archive"} title={ended ? "Restore" : "Archive"} disabled={busy}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); void archive(); }}
            className={cn("absolute top-1.5 right-9 flex size-7 items-center justify-center rounded-md bg-card text-muted-foreground opacity-0 shadow-xs ring-1 ring-border/40 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100", busy && "opacity-100")}>
            {ended ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
          </button>
          <button type="button" aria-label="More actions" aria-haspopup="menu" aria-expanded={open}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(!open); }}
            className={cn("absolute top-1.5 right-1.5 flex size-7 items-center justify-center rounded-md bg-card text-muted-foreground opacity-0 shadow-xs ring-1 ring-border/40 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100", open && "opacity-100")}>
            <MoreHorizontal className="size-3.5" />
          </button>
        </div>
      )}>
      {() => (
        <>
          <MenuItem onClick={() => void archive()}>{ended ? <ArchiveRestore /> : <Archive />}{ended ? "Restore" : "Archive"}</MenuItem>
          {s.sandboxId && <MenuItem danger onClick={remove}><Trash2 />Delete sandbox</MenuItem>}
        </>
      )}
    </Menu>
  );
}

function SessionRowLink({ s, active, now, hideRepo, supplement }: { s: SessionSummary; active: boolean; now: number; hideRepo?: boolean; supplement?: React.ReactNode }) {
  const { Link } = useSandUi();
  const ended = s.status === "archived";
  const extra = hideRepo ? extraRepos(s) : [];
  const tone = toneOf(s);
  const needs = tone === "warn" || tone === "danger";
  const chip = s.status === "failed" && s.attention !== "error" ? "Failed" : CHIP[s.attention];
  const meta = [!hideRepo && s.repos.length ? s.repos.join(", ") : "", s.harnessLabel, s.backend.kind === "azure" ? "Azure" : "Docker"].filter(Boolean).join(" \u00b7 ");
  return (
    <Link route={{ to: "session", id: s.id, projectId: s.project.id }} title={s.lastText}
      className={cn("block min-h-10 rounded-lg px-2.5 py-2 hover:bg-accent", active && "bg-accent", ended && "opacity-75")}>
      <div className="flex items-center gap-2.5">
        <StatusIcon s={s} />
        <span className={cn("min-w-0 truncate text-[13px]", s.unread ? "font-semibold" : "font-medium", "flex-1")}>{s.title}</span>
        {s.unread && <span className="size-1.5 shrink-0 rounded-full bg-info"><span className="sr-only">Unread</span></span>}
        {extra.length > 0 && <span title={extra.join(", ")} className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">+{extra.length}</span>}
        {s.mode === "terminal" && <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-label="Terminal session" />}
        {!needs && <span className="max-w-[42%] shrink-0 truncate text-[11px] text-muted-foreground">{meta}</span>}
        <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">{relTime(ended ? s.archivedAt! : s.updatedAt, now)}</span>
      </div>
      {supplement && <div className="mt-0.5 truncate pl-6 text-[11px] text-muted-foreground">{supplement}</div>}
      {needs && (
        <div className="mt-1 flex items-center gap-2 pl-6 text-[11px] text-muted-foreground">
          {chip && <span className={cn("shrink-0 rounded-full px-2 py-px font-medium", tone === "danger" ? "bg-danger-bg text-danger" : "bg-warn-bg text-warn")}>{chip}</span>}
          <span className="truncate">{s.lastText}</span>
        </div>
      )}
    </Link>
  );
}

function TranscriptHits({ hits, loading, now }: { hits: SearchHit[]; loading: boolean; now: number }) {
  const { Link } = useSandUi();
  return (
    <section aria-label="Transcript matches" className="rounded-xl bg-card p-1.5 shadow-xs ring-1 ring-border/40">
      <div className="flex items-center gap-1.5 px-2.5 py-2 text-[13px] font-medium text-muted-foreground">
        <Search className="size-3" /> In transcripts <span className="font-normal">{loading ? "…" : hits.length}</span>
      </div>
      {!loading && hits.length === 0 && <div className="px-3 py-2 text-xs text-muted-foreground">No match.</div>}
      {hits.map((h) => {
        const Icon = h.itemKind === "tool_call" ? Wrench : h.itemKind === "user_message" || h.itemKind === "assistant_message" ? MessageSquare : FileText;
        const parts = h.snippet.split(/\[\[|\]\]/);
        return (
          <Link key={h.sessionId + h.itemId} route={{ to: "session", id: h.sessionId, item: h.itemId }}
            className="block rounded-lg px-2.5 py-2 hover:bg-accent">
            <div className="flex items-center gap-2 text-[12px]">
              <Icon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate font-medium">{h.sessionTitle}</span>
              {h.ended && <span className="text-[11px] text-muted-foreground">ended</span>}
              <span className="text-[11px] text-muted-foreground">{relTime(h.at, now)}</span>
            </div>
            <div className="mt-0.5 line-clamp-2 pl-5.5 text-xs text-muted-foreground">
              {parts.map((p, i) => i % 2 ? <mark key={i} className="rounded bg-warn-bg px-0.5 text-foreground">{p}</mark> : <span key={i}>{p}</span>)}
            </div>
          </Link>
        );
      })}
    </section>
  );
}
