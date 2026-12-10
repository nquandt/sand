import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export function EmptyState({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("py-6 text-center text-muted-foreground", className)}>{children}</p>;
}

export function LoadingState({ label = "Loading…", className }: { label?: string; className?: string }) {
  return <p role="status" className={cn("text-xs text-muted-foreground", className)}>{label}</p>;
}

export function ErrorState({ children, className }: { children: ReactNode; className?: string }) {
  return <p role="alert" className={cn("rounded-md bg-danger-bg px-3 py-2 text-xs text-danger", className)}>{children}</p>;
}
