import { Cloud, Container, Loader2 } from "lucide-react";
import type { Attention, Backend, SessionStatus } from "@sand/client-core/types.ts";
import { Badge, type Tone } from "./ui/badge.tsx";
import { cn } from "../lib/utils.ts";
import { groupOf, GROUPS, type Group } from "../lib/status-groups.ts";
export { groupOf, GROUPS, type Group };

const ATTENTION: Record<Exclude<Attention, "none">, { label: string; tone: Tone }> = {
  approval: { label: "Approval", tone: "warn" },
  input: { label: "Question", tone: "violet" },
  review: { label: "Review", tone: "info" },
  error: { label: "Failed", tone: "danger" },
};
const STATUS: Record<SessionStatus, { label: string; tone: Tone }> = {
  starting: { label: "Starting", tone: "info" },
  idle: { label: "Idle", tone: "neutral" },
  running: { label: "Running", tone: "ok" },
  paused: { label: "Paused", tone: "outline" },
  moving: { label: "Moving", tone: "info" },
  failed: { label: "Failed", tone: "danger" },
  archived: { label: "Ended", tone: "outline" },
};

/** One badge: the attention if there is one, else the status. */
export function StatusBadge({ status, attention, className }: { status: SessionStatus; attention: Attention; className?: string }) {
  const a = attention !== "none" && attention !== "review" ? ATTENTION[attention] : undefined;
  const s = a ?? (attention === "review" && status === "idle" ? ATTENTION.review : STATUS[status]);
  const spin = !a && (status === "running" || status === "starting" || status === "moving");
  return (
    <Badge tone={s.tone} className={className}>
      {spin ? <Loader2 className="animate-spin" /> : <span className={cn("size-1.5 rounded-full bg-current", status === "paused" || status === "archived" ? "opacity-50" : "")} />}
      {s.label}
    </Badge>
  );
}

export function BackendLabel({ backend, className }: { backend: Backend; className?: string }) {
  const Icon = backend.kind === "azure" ? Cloud : Container;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1", className)} title={`${backend.kind} ${backend.label}`}>
      <Icon className="size-3 shrink-0" />
      <span className="truncate">{backend.kind === "azure" ? "Azure" : "Docker"} · {backend.label}</span>
    </span>
  );
}
