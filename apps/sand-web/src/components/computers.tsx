// Settings, "Computers": the computers of the local agent (docs/host-agent.md), with the online state and a revoke.
import { useCallback, useEffect, useRef, useState } from "react";
import { Laptop } from "lucide-react";
import { api } from "@/api.ts";
import type { Computer } from "@sand/client-core/types.ts";
import { useNow } from "@sand/ui-session/lib/hooks.ts";
import { relTime } from "@sand/ui-session/lib/utils.ts";
import { Badge } from "@sand/ui-session/components/ui/badge.tsx";
import { Button } from "@sand/ui-session/components/ui/button.tsx";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const PLATFORMS: Record<Computer["platform"], string> = { windows: "Windows", darwin: "macOS", linux: "Linux" };

export interface ComputersContentProps {
  list: { available: boolean; computers: Computer[] } | undefined;
  error: string | null;
  now: number;
  busyId: string | null;
  onRevoke(id: string, name: string): void;
}

/** The list with no data loading, thus a test renders it. */
export function ComputersContent({ list, error, now, busyId, onRevoke }: ComputersContentProps) {
  if (!list) return error ? <p role="alert" className="text-[13px] text-danger">{error}</p> : <p className="text-[13px] text-muted-foreground">Loading…</p>;
  if (!list.available) return <p className="text-[13px] text-muted-foreground">This control plane has no local agent.</p>;
  return (
    <div className="space-y-2">
      {list.computers.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          No computer. Run <code className="font-mono">sand host enable</code> on a computer with Docker: the web app can then make sandboxes there.
        </p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {list.computers.map((c) => (
            <li key={c.id} className="flex items-center gap-2.5 px-3 py-2">
              <Laptop className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium">{c.name}</div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {PLATFORMS[c.platform]} · sand {c.version}
                  {c.online ? " · Docker online" : c.lastSeenAt ? ` · last seen ${relTime(Date.parse(c.lastSeenAt), now)} ago` : " · not seen yet"}
                  {c.outdated && ` · another release than this control plane: run "sand update", then "sand host enable", on ${c.name}`}
                </div>
              </div>
              {c.outdated ? (
                <Badge tone="outline" title={`Run "sand update", then "sand host enable", on ${c.name}`}>Run sand update</Badge>
              ) : (
                <Badge tone={c.online ? "ok" : "outline"}>{c.online ? "Online" : "Offline"}</Badge>
              )}
              <Button variant="ghost" size="sm" disabled={busyId === c.id} onClick={() => onRevoke(c.id, c.name)} aria-label={`Revoke ${c.name}`}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
    </div>
  );
}

export function ComputersPanel() {
  const [list, setList] = useState<{ available: boolean; computers: Computer[] }>();
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const live = useRef(false);
  const now = useNow();

  const load = useCallback(async () => {
    try {
      const current = await api.listComputers();
      if (live.current) { setList(current); setError(null); }
    } catch (e) {
      if (live.current) setError(message(e));
    }
  }, []);

  useEffect(() => {
    live.current = true;
    void load();
    return () => { live.current = false; };
  }, [load]);

  const revoke = async (id: string, name: string) => {
    if (!window.confirm(`Revoke ${name}? Its agent stops at once, and the web app can no longer make sandboxes there. The sandboxes on it stay.`)) return;
    setBusyId(id);
    setError(null);
    try {
      await api.revokeComputer(id);
      await load();
    } catch (e) {
      if (live.current) setError(`Could not revoke the computer: ${message(e)}`);
    } finally {
      if (live.current) setBusyId(null);
    }
  };

  return <ComputersContent list={list} error={error} now={now} busyId={busyId} onRevoke={(id, name) => void revoke(id, name)} />;
}
