import type { ApprovalMode } from "@sand/client-core/types.ts";
import { cn } from "../lib/utils.ts";

export function ApprovalModeSelect({ value, onChange, disabled, className, compact }: {
  value: ApprovalMode;
  onChange: (mode: ApprovalMode) => void;
  disabled?: boolean;
  className?: string;
  compact?: boolean;
}) {
  return (
    <select
      aria-label="Approval mode"
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value as ApprovalMode)}
      className={cn(compact ? "h-7 min-h-7 rounded-md bg-transparent px-1 text-xs text-muted-foreground hover:bg-accent" : "min-h-10 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:bg-accent", className)}
    >
      <option value="auto">Auto</option>
      <option value="ask">Ask</option>
    </select>
  );
}
