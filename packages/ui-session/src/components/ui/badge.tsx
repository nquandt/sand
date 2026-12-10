import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils.ts";

const tones = {
  neutral: "bg-muted text-muted-foreground",
  outline: "border border-border text-muted-foreground",
  warn: "bg-warn-bg text-warn",
  danger: "bg-danger-bg text-danger",
  info: "bg-info-bg text-info",
  ok: "bg-muted text-ok",
  violet: "bg-violet-bg text-violet",
} as const;
export type Tone = keyof typeof tones;

export function Badge({ tone = "neutral", className, ...p }: HTMLAttributes<HTMLSpanElement> & { tone?: Tone }) {
  return <span className={cn("inline-flex items-center gap-1 rounded px-1.5 py-px text-[11px] leading-4 font-medium whitespace-nowrap [&_svg]:size-3", tones[tone], className)} {...p} />;
}
