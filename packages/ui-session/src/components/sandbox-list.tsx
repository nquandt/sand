// A sandbox in the list of sandboxes, and the form for a new cloud sandbox. From a sandbox, open its chat session,
// the agent, or a shell. The control plane starts, stops, repairs, and deletes only its own cloud sandboxes; a
// sandbox on a computer gets a hint with the CLI command. The same rules as the old page (src/web/index.html).
import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Activity, Archive, ArchiveRestore, Bot, Cloud, Container, MessageSquare, Play, RotateCcw, Square, SquareTerminal, Trash2, Wrench } from "lucide-react";
import type { SandboxInfo, SandboxOverview } from "@sand/client-core/types.ts";
import { useSandUi } from "../context.tsx";
import { useNow } from "../lib/hooks.ts";
import { archiveSessionMutation, createSandboxMutation, deleteSandboxMutation, runMutation, sandboxCommandMutation, startFreshMutation } from "../lib/mutations.ts";
import { SandboxActivity } from "./activity.tsx";
import { relTime } from "../lib/utils.ts";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Input, Label, Select } from "./ui/input.tsx";

/** The short form of a sandbox ID: the first 8 characters after "sbx_". The CLI takes it too. */
export const shortSandboxId = (id: string) => id.replace(/^sbx_/, "").slice(0, 8);

/**
 * The filters of the Sandboxes page (0.20.0). Name: a part of the name. Label: "key=value" texts with spaces between
 * them; all must match. Labels are opaque: the page only compares them.
 */
export interface SandboxFilter {
  name: string;
  label: string;
  status: string;
  repo: string;
}

export const NO_SANDBOX_FILTER: SandboxFilter = { name: "", label: "", status: "", repo: "" };

export function filterSandboxes(sandboxes: SandboxInfo[], filter: SandboxFilter): SandboxInfo[] {
  const name = filter.name.trim().toLowerCase();
  const labels = filter.label.split(/\s+/).filter(Boolean).map((pair) => {
    const at = pair.indexOf("=");
    return at < 0 ? { key: pair, value: null } : { key: pair.slice(0, at), value: pair.slice(at + 1) };
  });
  return sandboxes.filter((s) =>
    (!name || s.name.toLowerCase().includes(name)) &&
    (!filter.status || s.state === filter.status) &&
    (!filter.repo || s.repos.includes(filter.repo)) &&
    labels.every(({ key, value }) => (value === null ? key in s.labels : s.labels[key] === value)));
}

/** The filter bar of the Sandboxes page: name, label, status and repository. */
export function SandboxFilters({ sandboxes, filter, onChange }: { sandboxes: SandboxInfo[]; filter: SandboxFilter; onChange: (filter: SandboxFilter) => void }) {
  const states = [...new Set(sandboxes.map((s) => s.state))].sort();
  const repos = [...new Set(sandboxes.flatMap((s) => s.repos))].sort();
  return (
    <div className="grid gap-2 sm:grid-cols-4" data-testid="sandbox-filters">
      <Input aria-label="Filter by name" placeholder="Name" value={filter.name} onChange={(e) => onChange({ ...filter, name: e.target.value })} />
      <Input aria-label="Filter by label" placeholder="Label, e.g. team=core" value={filter.label} autoCapitalize="none" spellCheck={false} onChange={(e) => onChange({ ...filter, label: e.target.value })} />
      <Select aria-label="Filter by status" value={filter.status} onChange={(e) => onChange({ ...filter, status: e.target.value })}>
        <option value="">All states</option>
        {states.map((state) => <option key={state} value={state}>{state.charAt(0).toUpperCase() + state.slice(1)}</option>)}
      </Select>
      <Select aria-label="Filter by repository" value={filter.repo} onChange={(e) => onChange({ ...filter, repo: e.target.value })}>
        <option value="">All repositories</option>
        {repos.map((repo) => <option key={repo} value={repo}>{repo}</option>)}
      </Select>
    </div>
  );
}

/**
 * A sandbox with its commands. Each command is a mutation: it invalidates the sandbox list (and a delete takes the
 * sandbox out of the cached list at once). `onChange`: called after each command, for an app that keeps its own list.
 */
export function SandboxCard({ sandbox: s, terminals, onChange, duplicate = false }: { sandbox: SandboxInfo; terminals: boolean; onChange?: () => Promise<void> | void; /** More than one sandbox has the name: show the short ID and the start time. */ duplicate?: boolean }) {
  const { api, navigate } = useSandUi();
  const client = useQueryClient();
  const now = useNow();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState(false);
  const running = s.state === "running";
  const Icon = s.backend.kind === "azure" ? Cloud : Container;

  const act = async (label: string, run: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await run();
      await onChange?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const terminal = (command: "agent" | "shell") => navigate({ to: "sandboxTerminal", id: s.id, command });

  return (
    <li className="rounded-md border border-border p-3" data-testid={`sandbox-${s.name}`}>
      <div className="flex items-start gap-2.5">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[13px] font-semibold">{s.name}</span>
            <Badge tone={running ? (s.reachable ? "ok" : "warn") : "outline"}>{running ? (s.reachable ? "Running" : "Running, no connection") : s.state.charAt(0).toUpperCase() + s.state.slice(1)}</Badge>
            {s.archive?.archived && <Badge tone="outline">Archived</Badge>}
            {duplicate && <span className="font-mono text-[11px] text-muted-foreground" title={s.id}>{shortSandboxId(s.id)}</span>}
          </div>
          <div className="truncate text-[11px] text-muted-foreground">
            {s.backend.kind === "azure" ? "Azure" : "Docker"} · {s.location || s.backend.label}
            {duplicate && s.createdAt > 0 && <> · started {relTime(s.createdAt, now)}</>} · changed {relTime(s.updatedAt, now)}
          </div>
          {Object.keys(s.labels).length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1" data-testid="sandbox-labels">
              {Object.entries(s.labels).map(([key, value]) => <Badge key={key} tone="outline" className="font-mono">{key}={value}</Badge>)}
            </div>
          )}
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap gap-1.5">
        {s.chatSessionId && (
          <Button size="sm" variant="default" onClick={() => navigate({ to: "session", id: s.chatSessionId! })}><MessageSquare />Session</Button>
        )}
        {!s.chatSessionId && running && s.reachable && (
          <Button size="sm" onClick={() => navigate({ to: "new", sandbox: s.id })}><MessageSquare />New session</Button>
        )}
        {terminals && running && s.reachable && <>
          {s.hasAgent && !s.chatSessionId && <Button size="sm" onClick={() => terminal("agent")}><Bot />Agent session</Button>}
          <Button size="sm" onClick={() => terminal("shell")}><SquareTerminal />Shell</Button>
        </>}
        {s.owned && !running && <Button size="sm" disabled={!!busy} onClick={() => void act("start", () => runMutation(client, sandboxCommandMutation(api), { id: s.id, action: "start" }))}><Play />{busy === "start" ? "Starting…" : "Start"}</Button>}
        {s.owned && running && !s.reachable && <Button size="sm" disabled={!!busy} onClick={() => void act("repair", () => runMutation(client, sandboxCommandMutation(api), { id: s.id, action: "start" }))}><Wrench />{busy === "repair" ? "Repairing…" : "Repair"}</Button>}
        {s.owned && running && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act("stop", () => runMutation(client, sandboxCommandMutation(api), { id: s.id, action: "stop" }))}><Square />{busy === "stop" ? "Stopping…" : "Stop"}</Button>}
        {s.owned && (
          <Button size="sm" variant="ghost" disabled={!!busy} title="A new sandbox with this name, its repositories and labels, an empty workspace and a new session. This sandbox stays."
            onClick={() => void act("fresh", async () => { const { sessionId } = await runMutation(client, startFreshMutation(api), s); navigate({ to: "session", id: sessionId }); })}>
            <RotateCcw />{busy === "fresh" ? "Starting fresh…" : "Start fresh"}
          </Button>
        )}
        {s.archive && (
          <Button size="sm" variant="ghost" disabled={!!busy}
            onClick={() => void act("archive", () => runMutation(client, archiveSessionMutation(api), { id: s.archive!.sessionId, archived: !s.archive!.archived }))}>
            {s.archive.archived ? <ArchiveRestore /> : <Archive />}
            {busy === "archive" ? (s.archive.archived ? "Restoring…" : "Archiving…") : (s.archive.archived ? "Restore" : "Archive")}
          </Button>
        )}
        {s.owned && (
          <Button size="sm" variant="ghost" className="text-danger" disabled={!!busy}
            onClick={() => { if (confirm(`Delete the sandbox "${s.name}"? Its files go away.`)) void act("delete", () => runMutation(client, deleteSandboxMutation(api), s.id)); }}>
            <Trash2 />{busy === "delete" ? "Deleting…" : "Delete"}
          </Button>
        )}
        {/* The control plane writes the activity of its own sandboxes (a sandbox on a computer: a later slice). */}
        {s.owned && (
          <Button size="sm" variant="ghost" aria-expanded={activity} onClick={() => setActivity((a) => !a)} data-testid="sandbox-activity-toggle">
            <Activity />{activity ? "Hide activity" : "Activity"}
          </Button>
        )}
      </div>
      {activity && <SandboxActivity sandboxId={s.id} className="mt-2.5" />}

      {!s.owned && (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {running && !s.reachable
            ? <>No connection program. Run <code className="font-mono">sand agent {s.name}</code> on your computer.</>
            : !running ? <>Start it on your computer: <code className="font-mono">sand start {s.name}</code></> : null}
        </p>
      )}
      {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
    </li>
  );
}

const HARNESSES: [string, string][] = [["omp", "omp"], ["claude", "Claude Code"], ["", "No agent"]];

export function NewSandbox({ cloud, onDone }: { cloud: NonNullable<SandboxOverview["cloud"]>; onDone: () => void }) {
  const { api, Link } = useSandUi();
  const [name, setName] = useState("");
  const [harness, setHarness] = useState("omp");
  const create = useMutation(createSandboxMutation(api));
  // After a success the form stays busy until it closes.
  const busy = create.isPending || create.isSuccess;
  const error = create.error ? create.error.message : null;
  // The same rule as the old page.
  const valid = /^[a-z][a-z0-9-]{0,39}$/.test(name);

  const submit = () => create.mutate({ name, ...(harness ? { harness } : {}) }, { onSuccess: () => onDone() });

  return (
    <form className="space-y-3 rounded-md border border-border p-3" onSubmit={(e) => { e.preventDefault(); if (valid && !busy) submit(); }}>
      <div className="text-[13px] font-semibold">New cloud sandbox</div>
      <p className="text-[11px] text-muted-foreground">{cloud.backend} · {cloud.location} · <span className="font-mono">{cloud.image}</span></p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="sbx-name">Name</Label>
          <Input id="sbx-name" value={name} autoCapitalize="none" autoComplete="off" spellCheck={false} autoFocus placeholder="for example dev" onChange={(e) => setName(e.target.value.toLowerCase())} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="sbx-harness">Agent</Label>
          <Select id="sbx-harness" value={harness} onChange={(e) => setHarness(e.target.value)}>
            {HARNESSES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </Select>
        </div>
      </div>
      {name && !valid && <p className="text-[11px] text-danger">Use lower-case letters, digits, and "-". Start with a letter.</p>}
      {busy && <p className="text-[11px] text-muted-foreground">The service makes and prepares the sandbox. This can take one minute.</p>}
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" variant="default" size="sm" disabled={!valid || busy}>{busy ? "Making…" : "Make the sandbox"}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onDone}>Cancel</Button>
      </div>
      <p className="text-[11px] text-muted-foreground">A sandbox on your computer: run <code className="font-mono">sand new &lt;name&gt;</code>. <Link route={{ to: "settings" }} className="underline">Install the CLI</Link></p>
    </form>
  );
}
