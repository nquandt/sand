// A dialog: a bottom sheet on a phone, a centered box on a wide screen.
import { useEffect, type ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "./button.tsx";

export function Sheet({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center" onClick={onClose}>
      <div role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}
        className="pb-safe w-full max-w-md rounded-t-xl border border-border bg-card p-4 shadow-xl sm:rounded-xl">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold">{title}</h2>
          <Button variant="ghost" size="iconSm" className="min-h-10 min-w-10" onClick={onClose} aria-label="Close"><X /></Button>
        </div>
        {children}
      </div>
    </div>
  );
}
