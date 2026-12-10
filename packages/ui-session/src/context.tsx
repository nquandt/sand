// What the session views need from the app that shows them: the API and the navigation.
// The app owns the router; the views name a destination (`SandRoute`) and the app maps it to its own paths.
import { createContext, useContext, type ComponentType, type ReactNode } from "react";
import type { SandApi } from "@sand/client-core/api.ts";

/** A page that a view links to. */
export type SandRoute =
  | { to: "session"; id: string; item?: string; projectId?: string }
  | { to: "new"; sandbox?: string }
  | { to: "settings" }
  | { to: "sandboxTerminal"; id: string; command: "agent" | "shell" };

export interface SandLinkProps {
  route: SandRoute;
  className?: string;
  title?: string;
  children?: ReactNode;
}

export interface SandUi {
  api: SandApi;
  /** A link to a page (an `<a>` that the router of the app handles). */
  Link: ComponentType<SandLinkProps>;
  /** Opens a page. */
  navigate(route: SandRoute): void;
}

const Context = createContext<SandUi | null>(null);

export function SandUiProvider({ value, children }: { value: SandUi; children?: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useSandUi(): SandUi {
  const ui = useContext(Context);
  if (!ui) throw new Error("The session views need a SandUiProvider.");
  return ui;
}

export function useSandApi(): SandApi {
  return useSandUi().api;
}
