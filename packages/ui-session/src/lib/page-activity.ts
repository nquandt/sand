// The gate of this page in the browser (@sand/client-core/page-activity.ts): hidden, or visible with no input for
// 15 minutes, is out of use. One gate for the page: the streams of HttpApi, the polls, and the terminal follow it.
import { useSyncExternalStore } from "react";
import { ALWAYS_ACTIVE, PageActivity, type ActivityGate, type PageEnvironment } from "@sand/client-core/page-activity.ts";

function browserEnvironment(): PageEnvironment {
  return {
    hidden: () => document.visibilityState === "hidden",
    on: (type, listener) => {
      if (type === "visibility") {
        document.addEventListener("visibilitychange", listener);
        return () => document.removeEventListener("visibilitychange", listener);
      }
      // The capture phase: a terminal or an editor that stops an event still counts as use.
      const options = { capture: true, passive: true };
      window.addEventListener(type, listener, options);
      return () => window.removeEventListener(type, listener, options);
    },
    now: () => Date.now(),
    setTimer: (run, ms) => setTimeout(run, ms),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
}

export const pageActivity: ActivityGate =
  typeof document === "undefined" || typeof window === "undefined" ? ALWAYS_ACTIVE : new PageActivity(browserEnvironment());

const subscribe = (listener: () => void) => pageActivity.subscribe(listener);
const isActive = () => pageActivity.active();

/** True while the page is in use. */
export function usePageActive(): boolean {
  return useSyncExternalStore(subscribe, isActive, () => true);
}
