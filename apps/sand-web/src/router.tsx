import { createRootRoute, createRoute, createRouter, lazyRouteComponent } from "@tanstack/react-router";
import { Shell } from "@/components/shell.tsx";
import type { ListSearch } from "@/components/session-list-pane.tsx";
import { api } from "@/api.ts";
import { queryClient } from "@/data/query-client.ts";
import {
  accountQuery, backendsQuery, computersQuery, harnessesQuery, repositoriesQuery, sandboxesQuery, sessionQuery, sessionsQuery,
} from "@sand/ui-session/lib/queries.ts";
import { LoadingState } from "@sand/ui-session/components/app-state.tsx";
import { SessionsIndex } from "./routes/sessions.tsx";
import { validateTerminalSearch } from "./routes/terminal-search.ts";

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

// The loaders fill the query cache (`ensureQueryData`): a cached value returns at once, thus a switch between two
// pages that the person saw shows no loading state. A failed load does not stop the page: the page shows the error.
// With `defaultPreload: "intent"`, a hover or a focus of a link runs the loader of its page before the click.
const ensure = async <T,>(work: Promise<T>): Promise<void> => { await work.catch(() => undefined); };

const root = createRootRoute({
  component: Shell,
  // The list of the shell (a wide screen) and the open tabs use the list with no filter.
  loader: () => { void queryClient.prefetchQuery(sessionsQuery(api)); },
});
const index = createRoute({
  getParentRoute: () => root, path: "/", component: SessionsIndex,
  validateSearch: (s: Record<string, unknown>): ListSearch => {
    const o: ListSearch = {};
    const q = str(s.q), b = str(s.backend), p = str(s.project);
    if (q) o.q = q;
    if (b) o.backend = b;
    if (p) o.project = p;
    return o;
  },
});
// The large pages load as their own chunks.
const session = createRoute({
  getParentRoute: () => root, path: "/s/$id", component: lazyRouteComponent(() => import("./routes/session.tsx"), "SessionPage"),
  validateSearch: (s: Record<string, unknown>): { item?: string } => { const item = str(s.item); return item ? { item } : {}; },
  loader: ({ params }) => ensure(queryClient.ensureQueryData(sessionQuery(api, params.id))),
});
const terminal = createRoute({
  getParentRoute: () => root, path: "/s/$id/terminal", component: lazyRouteComponent(() => import("./routes/terminal.tsx"), "SessionTerminalPage"),
  validateSearch: validateTerminalSearch,
  loader: ({ params }) => ensure(queryClient.ensureQueryData(sessionQuery(api, params.id))),
});
const sandboxTerminal = createRoute({
  getParentRoute: () => root, path: "/sandboxes/$id/terminal", component: lazyRouteComponent(() => import("./routes/terminal.tsx"), "SandboxTerminalPage"),
  validateSearch: validateTerminalSearch,
  loader: () => ensure(queryClient.ensureQueryData(sandboxesQuery(api))),
});
const newSession = createRoute({
  getParentRoute: () => root, path: "/new", component: lazyRouteComponent(() => import("./routes/new.tsx"), "NewSessionPage"),
  validateSearch: (s: Record<string, unknown>): { sandbox?: string } => { const sandbox = str(s.sandbox); return sandbox ? { sandbox } : {}; },
  loader: () => {
    // The page shows at once; the lists fill its selectors as they come.
    for (const query of [sandboxesQuery(api), repositoriesQuery(api), computersQuery(api), accountQuery(api)]) void queryClient.prefetchQuery(query as never);
    return ensure(queryClient.ensureQueryData(harnessesQuery(api)));
  },
});
const sandboxes = createRoute({
  getParentRoute: () => root, path: "/sandboxes", component: lazyRouteComponent(() => import("./routes/sandboxes.tsx"), "SandboxesPage"),
  loader: () => ensure(queryClient.ensureQueryData(sandboxesQuery(api))),
});
const docsIndex = createRoute({ getParentRoute: () => root, path: "/docs", component: lazyRouteComponent(() => import("./routes/docs.tsx"), "DocsPage") });
const docsPage = createRoute({ getParentRoute: () => root, path: "/docs/$", component: lazyRouteComponent(() => import("./routes/docs.tsx"), "DocsPage") });
const settings = createRoute({
  getParentRoute: () => root, path: "/settings", component: lazyRouteComponent(() => import("./routes/settings.tsx"), "SettingsPage"),
  loader: () => {
    void queryClient.prefetchQuery(backendsQuery(api));
    return ensure(queryClient.ensureQueryData(accountQuery(api)));
  },
});

export const router = createRouter({
  // The control plane serves the app under /app/ (`bun run build:control`); `vite dev` serves it under /.
  basepath: import.meta.env.BASE_URL.replace(/\/$/, "") || "/",
  routeTree: root.addChildren([index, session, terminal, sandboxes, sandboxTerminal, newSession, docsIndex, docsPage, settings]),
  // A hover or a focus of a link loads its page (the chunk and the loader). The query cache decides what is fresh,
  // thus the router always calls the loader (preload stale time 0).
  defaultPreload: "intent",
  defaultPreloadStaleTime: 0,
  // A page that waits shows the loading state only after 300 ms; a cached page shows at once.
  defaultPendingMs: 300,
  defaultPendingMinMs: 200,
  defaultPendingComponent: () => <LoadingState label="Loading…" className="flex h-full items-center justify-center" />,
});

declare module "@tanstack/react-router" {
  interface Register { router: typeof router }
}
