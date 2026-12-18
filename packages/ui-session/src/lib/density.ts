// How much of the agent's work the transcript shows. One choice for all sessions, kept in the browser.
import { useSyncExternalStore } from "react";
import type { Item } from "@sand/client-core/types.ts";

export type Density = "compact" | "detailed" | "verbose";

export const DENSITIES: { value: Density; label: string; hint: string }[] = [
  { value: "compact", label: "Compact", hint: "Messages, with the steps between them in one line" },
  { value: "detailed", label: "Detailed", hint: "Each tool call and thought in one line" },
  { value: "verbose", label: "Verbose", hint: "Tool calls and thoughts open" },
];

const KEY = "sand.transcript.density";
const listeners = new Set<() => void>();
let memory: Density | undefined;

const isDensity = (v: unknown): v is Density => v === "compact" || v === "detailed" || v === "verbose";

export function loadDensity(): Density {
  if (memory) return memory;
  try {
    const v = localStorage.getItem(KEY);
    if (isDensity(v)) return v;
  } catch { /* no storage */ }
  return "detailed";
}

export function saveDensity(v: Density): void {
  memory = v;
  try { localStorage.setItem(KEY, v); } catch { /* no storage: the choice lasts until the page closes */ }
  for (const l of listeners) l();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  const onStorage = (e: StorageEvent) => { if (e.key === KEY) { memory = undefined; cb(); } };
  window.addEventListener("storage", onStorage);
  return () => { listeners.delete(cb); window.removeEventListener("storage", onStorage); };
}

export function useDensity(): [Density, (v: Density) => void] {
  const v = useSyncExternalStore(subscribe, loadDensity, () => "detailed" as Density);
  return [v, saveDensity];
}

/** The kinds that compact mode folds into a line of steps. Messages, to-do lists, notices and compactions stay. */
const STEP_KINDS = new Set<Item["kind"]>(["tool_call", "reasoning", "subagent", "background_job"]);

export interface RowSpec {
  /** The ID of the item, or `steps:<first ID>` for a line of steps. */
  key: string;
  ids: string[];
  steps: boolean;
}

/** The rows of the transcript: one for each item, or in compact mode each run of steps in one row. */
export function buildRows(ids: readonly string[], kindOf: (id: string) => Item["kind"] | undefined, density: Density): RowSpec[] {
  if (density !== "compact") return ids.map((id) => ({ key: id, ids: [id], steps: false }));
  const rows: RowSpec[] = [];
  let run: RowSpec | undefined;
  for (const id of ids) {
    const kind = kindOf(id);
    if (kind && STEP_KINDS.has(kind)) {
      if (!run) rows.push(run = { key: `steps:${id}`, ids: [], steps: true });
      run.ids.push(id);
    } else {
      run = undefined;
      rows.push({ key: id, ids: [id], steps: false });
    }
  }
  return rows;
}
