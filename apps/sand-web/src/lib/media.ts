import { useSyncExternalStore } from "react";

/** True at the desktop width, where the list stands beside the session. */
export function useWide(): boolean {
  return useMedia("(min-width: 1024px)");
}
export function useMedia(query: string): boolean {
  return useSyncExternalStore(
    (cb) => { const m = window.matchMedia(query); m.addEventListener("change", cb); return () => m.removeEventListener("change", cb); },
    () => window.matchMedia(query).matches,
  );
}
