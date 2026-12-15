// The cache in IndexedDB (@tanstack/react-query-persist-client with an async storage persister over idb-keyval).
// The app restores it before the first render, thus the route loaders find the cached data.
import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import { persistQueryClient } from "@tanstack/react-query-persist-client";
import type { QueryClient } from "@tanstack/react-query";
import { createStore, del, get, set } from "idb-keyval";
import { cacheBuster, MAX_AGE_MS, shouldPersistQuery } from "./persist-rules.ts";

const KEY = "sand.query-cache";

function storage() {
  // A private window or a blocked IndexedDB: no persisted cache; the app works with the cache in memory.
  if (typeof indexedDB === "undefined") return undefined;
  const store = createStore("sand-web", "query-cache");
  return {
    getItem: (key: string) => get<string>(key, store).then((value) => value ?? null),
    setItem: (key: string, value: string) => set(key, value, store),
    removeItem: (key: string) => del(key, store),
  };
}

export const persister = createAsyncStoragePersister({ storage: storage(), key: KEY, throttleTime: 2_000 });

let stop: (() => void) | null = null;

/** Restores the cache of this person and this app version, then saves each change (at most each 2 s). */
export async function startPersistence(client: QueryClient, version: string, user: string): Promise<void> {
  const [unsubscribe, restored] = persistQueryClient({
    queryClient: client,
    persister,
    maxAge: MAX_AGE_MS,
    buster: cacheBuster(version, user),
    dehydrateOptions: { shouldDehydrateQuery: shouldPersistQuery, shouldDehydrateMutation: () => false },
  });
  stop = unsubscribe;
  await restored.catch(() => undefined);
}

/** At the sign-out: stop saving, and remove the cache from memory and from IndexedDB. */
export async function clearPersistedCache(client: QueryClient): Promise<void> {
  stop?.();
  stop = null;
  client.clear();
  await Promise.resolve(persister.removeClient()).catch(() => undefined);
}
