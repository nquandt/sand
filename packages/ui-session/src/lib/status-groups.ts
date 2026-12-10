import type { SessionSummary } from "@sand/client-core/types.ts";

export type Group = "waiting" | "progress" | "review" | "idle" | "ended";
export const GROUPS: { id: Group; label: string; hint: string }[] = [
  { id: "waiting", label: "Waiting", hint: "An approval, a question, or a failure needs you" },
  { id: "progress", label: "In progress", hint: "A turn runs" },
  { id: "review", label: "Review", hint: "A turn ended and you did not read it" },
  { id: "idle", label: "Idle", hint: "Nothing to do" },
  { id: "ended", label: "Ended", hint: "Read-only sessions" },
];

export function groupOf(s: SessionSummary): Group {
  if (s.status === "archived") return "ended";
  if (s.attention === "approval" || s.attention === "input" || s.attention === "error" || s.status === "failed") return "waiting";
  if (s.status === "running" || s.status === "starting" || s.status === "moving") return "progress";
  if (s.attention === "review") return "review";
  return "idle";
}

