// Offers a reload only after the current HTML advertises a different hashed main script.
import { useEffect, useState } from "react";
import { RotateCw, X } from "lucide-react";
import { hardReload } from "../lib/app-reload.ts";
import { pageActivity } from "../lib/page-activity.ts";
import { loadedMainScript, newBuild } from "../lib/web-update.ts";

export function WebUpdateBar({ appName, baseUrl }: { appName: string; baseUrl: string }) {
  const found = useNewBuild(baseUrl);
  const [hidden, setHidden] = useState(false);
  if (!found || hidden) return null;
  return (
    <div role="status" className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-2 text-[13px]">
      <span className="min-w-0 flex-1">A new version of {appName} is available.</span>
      <button type="button" onClick={() => void hardReload(baseUrl)}
        className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90">
        <RotateCw className="size-3.5" />Reload
      </button>
      <button type="button" aria-label="Not now" title="Not now" onClick={() => setHidden(true)}
        className="inline-flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent">
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/** The check runs when the page is in use again and every 10 minutes while it is in use, and stops after the first find. */
function useNewBuild(baseUrl: string): boolean {
  const [found, setFound] = useState(false);
  useEffect(() => {
    if (found) return;
    const loaded = loadedMainScript();
    if (!loaded) return;
    let last = 0;
    let stopped = false;
    const check = async () => {
      if (!pageActivity.active() || Date.now() - last < 60_000) return;
      last = Date.now();
      const get = async () => {
        const answer = await fetch(baseUrl, { cache: "no-store" });
        if (!answer.ok) throw new Error(String(answer.status));
        return answer.text();
      };
      if (!stopped && (await newBuild(loaded, get))) setFound(true);
    };
    const timer = setInterval(() => void check(), 10 * 60_000);
    const off = pageActivity.subscribe(() => void check());
    window.addEventListener("focus", check);
    return () => {
      stopped = true;
      clearInterval(timer);
      off();
      window.removeEventListener("focus", check);
    };
  }, [baseUrl, found]);
  return found;
}
