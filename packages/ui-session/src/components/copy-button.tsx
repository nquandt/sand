// A copy button: the Copy icon, then a check and "Copied" for a moment. The look of the hover buttons of the session list.
import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText, COPIED_MS, realSchedule, type Schedule } from "../lib/clipboard.ts";
import { cn } from "../lib/utils.ts";

/**
 * Copies the text and calls onCopied(true), then onCopied(false) after COPIED_MS. Returns the handle of the timer, or
 * undefined when the copy failed. The button below uses it; the tests call it with their own copy and schedule.
 */
export async function copyWithFeedback(
  text: string,
  onCopied: (copied: boolean) => void,
  copy: (text: string) => Promise<boolean> = copyText,
  schedule: Schedule = realSchedule,
): Promise<unknown> {
  if (!(await copy(text))) return undefined;
  onCopied(true);
  return schedule.set(() => onCopied(false), COPIED_MS);
}

/** A button that copies `text`. `label` is its accessible name ("Copy message"); after a copy it is "Copied". */
export function CopyButton({ text, label, className }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<unknown>(undefined);
  useEffect(() => () => realSchedule.clear(timer.current), []);
  const onClick = () => {
    realSchedule.clear(timer.current);
    void copyWithFeedback(text, setCopied).then((t) => { realSchedule.clear(timer.current); timer.current = t; });
  };
  // `relative`: the sr-only status (position: absolute) stays in the button, so it never adds scroll height to the page.
  return (
    <button type="button" onClick={onClick} aria-label={copied ? "Copied" : label} title={label} data-copied={copied ? "" : undefined}
      className={cn("relative flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:opacity-100", className)}>
      {copied ? <Check className="size-3.5 text-ok" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
      <span className="sr-only" role="status">{copied ? "Copied" : ""}</span>
    </button>
  );
}
