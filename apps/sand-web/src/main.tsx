import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import "./index.css";
import "@sand/ui-session/lib/theme.ts";
import { clearReloadQuery } from "@sand/ui-session/lib/app-reload.ts";
import { prepareSignIn } from "./api.ts";
import { router } from "./router.tsx";
import { ui } from "./ui.tsx";
import { SandUiProvider } from "@sand/ui-session/context.tsx";
import { SignInFailed } from "@sand/ui-session/components/signin-failed.tsx";
import { captureInstallPrompt } from "./lib/install.ts";

clearReloadQuery(location, history);
captureInstallPrompt();
const root = createRoot(document.getElementById("root")!);

// The sign-in comes first: the pages send no request without a token.
prepareSignIn().then(
  () => root.render(<StrictMode><SandUiProvider value={ui}><RouterProvider router={router} /></SandUiProvider></StrictMode>),
  (error: unknown) => root.render(<SignInFailed message={error instanceof Error ? error.message : String(error)} />),
);
