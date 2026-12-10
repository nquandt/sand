// Sandboxes: all sandboxes of the person (GET /v1/sandboxes). A sandbox and the form for a new cloud sandbox are in
// @sand/ui-session (components/sandbox-list.tsx).
import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { api } from "@/api.ts";
import { startPoll } from "@sand/client-core/page-activity.ts";
import { pageActivity } from "@sand/ui-session/lib/page-activity.ts";
import type { SandboxOverview } from "@sand/client-core/types.ts";
import { filterSandboxes, NewSandbox, NO_SANDBOX_FILTER, SandboxCard, SandboxFilters, type SandboxFilter } from "@sand/ui-session/components/sandbox-list.tsx";
import { PageHeader } from "@/components/shell.tsx";
import { Button } from "@sand/ui-session/components/ui/button.tsx";
import { EmptyState, ErrorState, LoadingState } from "@sand/ui-session/components/app-state.tsx";

/** The poll of the list. It stops while the page is out of use, and loads at once when it is in use again. */
const REFRESH_MS = 5000;

export function SandboxesPage() {
  const [overview, setOverview] = useState<SandboxOverview>();
  const [error, setError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [filter, setFilter] = useState<SandboxFilter>(NO_SANDBOX_FILTER);

  const load = useCallback(async () => {
    try {
      setOverview(await api.getSandboxes());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => startPoll(pageActivity, load, () => REFRESH_MS), [load]);
  // A name is not unique (0.20.0): a sandbox whose name another sandbox has shows its short ID and start time.
  const counts = new Map<string, number>();
  for (const s of overview?.sandboxes ?? []) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
  const shown = overview ? filterSandboxes(overview.sandboxes, filter) : [];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader back backTo="/settings" title="Sandboxes" sub={overview ? `${overview.sandboxes.length} sandboxes` : undefined}
        actions={overview?.cloud && !making && <Button size="sm" variant="default" onClick={() => setMaking(true)}><Plus />New cloud sandbox</Button>} />
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl space-y-3 p-4">
          {error && <ErrorState className="text-[13px]">The list did not load: {error}</ErrorState>}
          {making && overview?.cloud && <NewSandbox cloud={overview.cloud} onDone={() => { setMaking(false); void load(); }} />}
          {overview && !overview.terminals && <p className="text-[13px] text-muted-foreground">This service opens no terminals.</p>}
          {!overview && !error && <LoadingState label="Loading…" />}
          {overview?.sandboxes.length === 0 && (
            <EmptyState className="py-0 text-left text-[13px]">
              No sandboxes. {overview.cloud ? "Make a cloud sandbox, or run " : "Run "}<code className="font-mono">sand new &lt;name&gt;</code> on your computer.
            </EmptyState>
          )}
          {overview && overview.sandboxes.length > 0 && <SandboxFilters sandboxes={overview.sandboxes} filter={filter} onChange={setFilter} />}
          {overview && overview.sandboxes.length > 0 && shown.length === 0 && (
            <EmptyState className="py-0 text-left text-[13px]">No sandbox matches the filters.</EmptyState>
          )}
          <ul className="space-y-2">
            {overview && shown.map((s) => <SandboxCard key={s.id} sandbox={s} terminals={overview.terminals} onChange={load} duplicate={(counts.get(s.name) ?? 0) > 1} />)}
          </ul>
        </div>
      </div>
    </div>
  );
}
