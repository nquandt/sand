// The install of the web app as an app (PWA). The browser sends `beforeinstallprompt` one time, perhaps before
// the Settings page opens. Thus main.tsx calls captureInstallPrompt() at the start, and the page reads the event later.
import { useSyncExternalStore } from "react";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let pending: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const changed = () => { for (const l of listeners) l(); };

export function captureInstallPrompt(): void {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    pending = event as InstallPromptEvent;
    changed();
  });
  window.addEventListener("appinstalled", () => { pending = null; changed(); });
}

/** True when the page runs as an installed app. */
export function isInstalledApp(): boolean {
  return matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** iOS and iPadOS: the browser sends no event. The person uses Share, then "Add to Home Screen". */
export function isAppleMobile(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

/** The install function of the browser, or null when the browser did not offer an install. */
export function useInstallPrompt(): (() => Promise<void>) | null {
  const event = useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l); }, () => pending);
  if (!event) return null;
  return async () => {
    await event.prompt();
    await event.userChoice;
    pending = null;
    changed();
  };
}
