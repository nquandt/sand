import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import { Shell } from "@/components/shell.tsx";
import type { ListSearch } from "@/components/session-list-pane.tsx";
import { SessionsIndex } from "./routes/sessions.tsx";
import { SessionPage } from "./routes/session.tsx";
import { SandboxTerminalPage, SessionTerminalPage, validateTerminalSearch } from "./routes/terminal.tsx";
import { NewSessionPage } from "./routes/new.tsx";
import { SettingsPage } from "./routes/settings.tsx";
import { SandboxesPage } from "./routes/sandboxes.tsx";
import { DocsPage } from "./routes/docs.tsx";

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

const root = createRootRoute({ component: Shell });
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
const session = createRoute({
  getParentRoute: () => root, path: "/s/$id", component: SessionPage,
  validateSearch: (s: Record<string, unknown>): { item?: string } => { const item = str(s.item); return item ? { item } : {}; },
});
const terminal = createRoute({ getParentRoute: () => root, path: "/s/$id/terminal", component: SessionTerminalPage, validateSearch: validateTerminalSearch });
const sandboxTerminal = createRoute({ getParentRoute: () => root, path: "/sandboxes/$id/terminal", component: SandboxTerminalPage, validateSearch: validateTerminalSearch });
const newSession = createRoute({
  getParentRoute: () => root, path: "/new", component: NewSessionPage,
  validateSearch: (s: Record<string, unknown>): { sandbox?: string } => { const sandbox = str(s.sandbox); return sandbox ? { sandbox } : {}; },
});
const sandboxes = createRoute({ getParentRoute: () => root, path: "/sandboxes", component: SandboxesPage });
const docsIndex = createRoute({ getParentRoute: () => root, path: "/docs", component: DocsPage });
const docsPage = createRoute({ getParentRoute: () => root, path: "/docs/$", component: DocsPage });
const settings = createRoute({ getParentRoute: () => root, path: "/settings", component: SettingsPage });

export const router = createRouter({
  // The control plane serves the app under /app/ (`bun run build:control`); `vite dev` serves it under /.
  basepath: import.meta.env.BASE_URL.replace(/\/$/, "") || "/",
  routeTree: root.addChildren([index, session, terminal, sandboxes, sandboxTerminal, newSession, docsIndex, docsPage, settings]),
  defaultPreload: false,
});

declare module "@tanstack/react-router" {
  interface Register { router: typeof router }
}
