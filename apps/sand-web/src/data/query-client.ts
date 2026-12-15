// The one QueryClient of the app (the setup of Footing web): cached data shows at once, a query older than 30 s
// loads again in the background when a view uses it, and a focus of the window loads the shown queries again.
import { QueryClient } from "@tanstack/react-query";
import { MAX_AGE_MS } from "./persist-rules.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    // gcTime: the persisted cache keeps its queries for maxAge; a query that leaves the memory sooner is not persisted.
    queries: { staleTime: 30_000, refetchOnWindowFocus: true, retry: 1, gcTime: MAX_AGE_MS },
  },
});
