import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import "./index.css";
import "@sand/ui-session/lib/theme.ts";
import { clearReloadQuery } from "@sand/ui-session/lib/app-reload.ts";
import { currentUser, prepareSignIn } from "./api.ts";
import { queryClient } from "./data/query-client.ts";
import { startPersistence } from "./data/persist.ts";
import { router } from "./router.tsx";
import { ui } from "./ui.tsx";
import { SandUiProvider } from "@sand/ui-session/context.tsx";
import { SignInFailed } from "@sand/ui-session/components/signin-failed.tsx";
import { captureInstallPrompt } from "./lib/install.ts";

clearReloadQuery(location, history);
captureInstallPrompt();
const root = createRoot(document.getElementById("root")!);

// The sign-in comes first: the pages send no request without a token. Then the cache of this person comes back from
// IndexedDB before the first render, thus the route loaders and the pages show it at once.
prepareSignIn().then(
  async () => {
    await startPersistence(queryClient, __APP_VERSION__, await currentUser());
    root.render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <SandUiProvider value={ui}><RouterProvider router={router} /></SandUiProvider>
        </QueryClientProvider>
      </StrictMode>,
    );
  },
  (error: unknown) => root.render(<SignInFailed message={error instanceof Error ? error.message : String(error)} />),
);
