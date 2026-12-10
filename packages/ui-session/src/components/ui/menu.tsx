// A small popover menu: a button opens a list; a click outside or Escape closes it.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/utils.ts";
import { menuPlace, type MenuPlace } from "../../lib/menu-place.ts";

export function Menu({ trigger, children, align = "end", className, open: openProp, onOpenChange }: {
  trigger: (p: { open: boolean; toggle: () => void }) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: "start" | "end";
  className?: string;
  /** Controlled use (for example a right-click opener): the parent keeps the state. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [inner, setInner] = useState(false);
  const open = openProp ?? inner;
  const setOpen = (value: boolean | ((current: boolean) => boolean)) => {
    const next = typeof value === "function" ? value(open) : value;
    if (onOpenChange) onOpenChange(next);
    else setInner(next);
  };
  const [place, setPlace] = useState<MenuPlace>({ side: "bottom", align });
  const ref = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // The side comes from the free space: a button at the bottom of the screen (the account button of the side rail)
  // opens the menu upward, and a button at the left edge aligns the menu to its left.
  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const size = list.current?.getBoundingClientRect();
    setPlace(menuPlace(ref.current.getBoundingClientRect(), { width: size?.width ?? 192, height: size?.height ?? 240 }, { width: window.innerWidth, height: window.innerHeight }, align));
  }, [open, align]);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", down); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div ref={list} role="menu" className={cn("absolute z-50 min-w-48 rounded-lg border border-border bg-card p-1 shadow-lg", place.side === "top" ? "bottom-full mb-1" : "top-full mt-1", place.align === "end" ? "right-0" : "left-0", className)}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
export function MenuItem({ onClick, children, danger, disabled, hint }: { onClick: () => void; children: ReactNode; danger?: boolean; disabled?: boolean; hint?: string }) {
  return (
    <button role="menuitem" disabled={disabled} onClick={onClick}
      className={cn("flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-accent disabled:opacity-50 [&_svg]:size-4 [&_svg]:text-muted-foreground", danger && "text-danger")}>
      {children}
      {hint && <span className="ml-auto text-xs text-muted-foreground">{hint}</span>}
    </button>
  );
}
export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="px-2 pt-1.5 pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{children}</div>;
}
