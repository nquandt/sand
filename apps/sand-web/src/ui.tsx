// The session views of @sand/ui-session in this app: the API of the pages, and the routes of the router.
import { Link } from "@tanstack/react-router";
import type { SandLinkProps, SandRoute, SandUi } from "@sand/ui-session/context.tsx";
import { api } from "./api.ts";
import { router } from "./router.tsx";

function AppLink({ route, ...rest }: SandLinkProps) {
  switch (route.to) {
    case "session": return <Link to="/s/$id" params={{ id: route.id }} search={route.item ? { item: route.item } : {}} {...rest} />;
    case "new": return <Link to="/new" search={route.sandbox ? { sandbox: route.sandbox } : {}} {...rest} />;
    case "settings": return <Link to="/settings" {...rest} />;
    case "sandboxTerminal": return <Link to="/sandboxes/$id/terminal" params={{ id: route.id }} search={{ command: route.command }} {...rest} />;
  }
}

function navigate(route: SandRoute): void {
  switch (route.to) {
    case "session":
      void (route.item ? router.navigate({ to: "/s/$id", params: { id: route.id }, search: { item: route.item } }) : router.navigate({ to: "/s/$id", params: { id: route.id } }));
      return;
    case "new":
      void (route.sandbox ? router.navigate({ to: "/new", search: { sandbox: route.sandbox } }) : router.navigate({ to: "/new" }));
      return;
    case "settings":
      void router.navigate({ to: "/settings" });
      return;
    case "sandboxTerminal":
      void router.navigate({ to: "/sandboxes/$id/terminal", params: { id: route.id }, search: { command: route.command } });
      return;
  }
}

export const ui: SandUi = { api, Link: AppLink, navigate };
