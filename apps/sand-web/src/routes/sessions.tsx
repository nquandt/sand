import { useSearch } from "@tanstack/react-router";
import { LayoutList } from "lucide-react";
import { useWide } from "@/lib/media.ts";
import { SessionListPane } from "@/components/session-list-pane.tsx";

/** "/": on a phone, the list is the page. On a wide screen, the shell shows the list, and this pane is empty. */
export function SessionsIndex() {
  const search = useSearch({ from: "/" });
  const wide = useWide();
  if (!wide) return <SessionListPane search={search} wide={false} />;
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground">
      <LayoutList className="size-8 opacity-40" />
      <p className="text-sm">Select a session, or start a new one.</p>
      <p className="text-xs opacity-70">Waiting sessions are at the top of the list.</p>
    </div>
  );
}
