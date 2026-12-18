// App-specific routes and session panes inside the shared responsive frame.
import type { ReactNode } from "react";
import { Link, Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useWide } from "@/lib/media.ts";
import { AppFrame, type AppFrameNavigationItem } from "@sand/ui-session/components/app-frame.tsx";
import { AppMenu } from "@sand/ui-session/components/app-menu.tsx";
import { PageHeader as SharedPageHeader } from "@sand/ui-session/components/settings-page.tsx";
import { Logo } from "@sand/ui-session/components/logo.tsx";
import { SessionListPane, type ListSearch } from "./session-list-pane.tsx";
import { sandNavigationItems } from "../navigation.ts";
import { WorkspaceProvider, WorkspaceTabs } from "./workspace.tsx";
export function Shell() {
  const wide = useWide();
  const navigate = useNavigate();
  const loc = useRouterState({ select: (s) => s.location });
  const path = loc.pathname;
  const withList = wide && (path === "/" || path.startsWith("/s/"));
  const activeId = path.startsWith("/s/") ? path.split("/")[2] : undefined;
  const sessionTabId = path.match(/^\/s\/([^/]+)$/)?.[1];
  const listSearch = (path === "/" ? loc.search : {}) as ListSearch;
  const navigationItems: AppFrameNavigationItem[] = sandNavigationItems(path).map(({ label, active, href, icon: Icon }) => ({
    label,
    active,
    content: <Link to={href} title={label} aria-label={label} className="flex size-full items-center justify-center rounded-md hover:bg-accent hover:text-foreground"><Icon /></Link>,
  }));
  const accountMenu = <AppMenu appName="sand" version={__APP_VERSION__} baseUrl={import.meta.env.BASE_URL} onSettings={() => void navigate({ to: "/settings" })} />;

  return (
    <AppFrame
      appName="sand"
      logo={<Link to="/" className="flex items-center justify-center" aria-label="sand"><Logo className="size-7" /></Link>}
      // On a phone, a session has the whole height: its back button goes to the list.
      navigationItems={!wide && sessionTabId ? [] : navigationItems}
      accountMenu={accountMenu}
      sidebar={withList ? <SessionListPane activeId={activeId} search={listSearch} wide /> : null}
      sidebarClassName="w-[380px] xl:w-[420px]"
      baseUrl={import.meta.env.BASE_URL}
    >
      <WorkspaceProvider currentId={sessionTabId}>
        <div className="flex h-full min-h-0 flex-col">
          {sessionTabId && <WorkspaceTabs currentId={sessionTabId} />}
          <div className="min-h-0 flex-1"><Outlet /></div>
        </div>
      </WorkspaceProvider>
    </AppFrame>
  );
}



/** A page header: a back button on a phone, the title, and actions. */
export function PageHeader({ title, sub, back, backTo = "/", actions, className }: { title: ReactNode; sub?: ReactNode; back?: boolean; backTo?: "/" | "/settings"; actions?: ReactNode; className?: string }) {
  return <SharedPageHeader title={title} sub={sub} actions={actions} className={className} back={back ? (
    <Link to={backTo} aria-label={backTo === "/" ? "Back to sessions" : "Back to settings"} className="flex size-10 items-center justify-center rounded-md hover:bg-accent">
      <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
    </Link>
  ) : undefined} />;
}
