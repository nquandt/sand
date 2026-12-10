import { useSyncExternalStore } from "react";

export type ThemeChoice = "system" | "light" | "dark";
const KEY = "sand.theme";
const listeners = new Set<() => void>();
const mq = window.matchMedia("(prefers-color-scheme: dark)");

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch { /* storage can be absent */ }
  return "system";
}
let choice: ThemeChoice = read();

function apply() {
  const dark = choice === "dark" || (choice === "system" && mq.matches);
  document.documentElement.classList.toggle("dark", dark);
  for (const l of listeners) l();
}
mq.addEventListener("change", apply);
apply();

export function setTheme(c: ThemeChoice) {
  choice = c;
  try { localStorage.setItem(KEY, c); } catch { /* ignore */ }
  apply();
}
const subscribe = (l: () => void) => { listeners.add(l); return () => void listeners.delete(l); };
export function useTheme(): { choice: ThemeChoice; resolved: "light" | "dark" } {
  const c = useSyncExternalStore(subscribe, () => choice);
  const dark = useSyncExternalStore(subscribe, () => document.documentElement.classList.contains("dark"));
  return { choice: c, resolved: dark ? "dark" : "light" };
}
