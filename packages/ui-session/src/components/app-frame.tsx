import { useSyncExternalStore, type ReactNode } from "react";
import { WebUpdateBar } from "./web-update-bar.tsx";
import { cn } from "../lib/utils.ts";
import { usePageActive } from "../lib/page-activity.ts";

const WIDE_QUERY = "(min-width: 1024px)";
const subscribeWide = (changed: () => void) => {
  const query = window.matchMedia(WIDE_QUERY);
  query.addEventListener("change", changed);
  return () => query.removeEventListener("change", changed);
};
const isWide = () => window.matchMedia(WIDE_QUERY).matches;

export function useAppWide() {
  return useSyncExternalStore(subscribeWide, isWide);
}

export interface AppFrameNavigationItem {
  label: string;
  active: boolean;
  content: ReactNode;
}

export function AppFrame({
  appName,
  logo,
  navigationItems,
  accountMenu,
  header = false,
  headerActions,
  sidebar,
  sidebarClassName,
  contentClassName,
  baseUrl,
  children,
}: {
  appName: string;
  logo: ReactNode;
  navigationItems: readonly AppFrameNavigationItem[];
  accountMenu?: ReactNode;
  header?: boolean;
  headerActions?: ReactNode;
  sidebar?: ReactNode;
  sidebarClassName?: string;
  contentClassName?: string;
  baseUrl: string;
  children: ReactNode;
}) {
  const wide = useAppWide();
  const showNavigation = wide && navigationItems.length > 0;
  const showMobileNavigation = !wide && navigationItems.length > 0;

  return (
    <div className={cn("flex h-dvh flex-col px-safe", !header && "pt-safe")}>
      <WebUpdateBar appName={appName} baseUrl={baseUrl} />
      <OutOfUseBar />
      {header && (
        <header className="pt-safe flex shrink-0 items-center gap-2 border-b border-border px-4 py-2">
          {logo}
          {headerActions && <div className="ml-auto flex items-center gap-1">{headerActions}</div>}
          {accountMenu}
        </header>
      )}
      <div className="flex min-h-0 flex-1">
        {showNavigation && (
          <nav aria-label={`${appName} navigation`} className="flex w-14 shrink-0 flex-col items-center gap-1 border-r border-border bg-muted/40 py-2">
            <div className="mb-2">{logo}</div>
            {navigationItems.map((item) => (
              <div key={item.label} title={item.label} aria-label={item.label} aria-current={item.active ? "page" : undefined}
                className={cn("flex size-11 items-center justify-center rounded-md text-muted-foreground [&_svg]:size-[18px]", item.active && "bg-accent text-foreground")}>
                {item.content}
              </div>
            ))}
            {accountMenu && <div className="mt-auto flex flex-col items-center gap-1">{accountMenu}</div>}
          </nav>
        )}
        {wide && sidebar && <aside className={cn("shrink-0 border-r border-border", sidebarClassName)}>{sidebar}</aside>}
        <main className={cn("min-h-0 min-w-0 flex-1", !showMobileNavigation && "pb-safe", contentClassName)}>{children}</main>
      </div>
      {showMobileNavigation && (
        <nav aria-label={`${appName} navigation`} className="grid shrink-0 grid-flow-col auto-cols-fr border-t border-border bg-background px-1 pt-1 pb-safe">
          {navigationItems.map((item) => (
            <div key={item.label} aria-current={item.active ? "page" : undefined} title={item.label}
              className={cn("flex min-w-0 flex-col items-center text-muted-foreground", item.active && "text-foreground")}>
              <div className={cn("flex size-11 items-center justify-center rounded-md [&_svg]:size-[18px]", item.active && "bg-accent")}>
                {item.content}
              </div>
              <span className="max-w-full truncate px-0.5 text-[10px] leading-4">{item.label}</span>
            </div>
          ))}
        </nav>
      )}
    </div>
  );
}

/** A visible page with no input for 15 minutes gets no updates (lib/page-activity.ts). Any input resumes them. */
function OutOfUseBar() {
  if (usePageActive()) return null;
  return (
    <div role="status" className="shrink-0 border-b border-border bg-muted px-3 py-1.5 text-[13px] text-muted-foreground">
      Updates paused: no use for 15 minutes. Move the mouse or press a key to continue.
    </div>
  );
}
