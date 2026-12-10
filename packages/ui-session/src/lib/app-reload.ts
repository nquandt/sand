export interface ReloadLocation {
  href: string;
  replace(url: string | URL): void;
}

export interface ReloadHistory {
  replaceState(data: unknown, title: string, url?: string | URL | null): void;
}

export interface ReloadEnvironment {
  location: ReloadLocation;
  serviceWorker?: { getRegistrations(): Promise<readonly { unregister(): Promise<boolean> }[]> };
  caches?: { keys(): Promise<string[]>; delete(name: string): Promise<boolean> };
  now?: () => number;
}

/** Unregister local workers and clear Cache Storage without touching sign-in storage, then load the app root fresh. */
export async function hardReload(baseUrl: string, environment = browserEnvironment()): Promise<void> {
  if (environment.serviceWorker) {
    try {
      const registrations = await environment.serviceWorker.getRegistrations();
      await Promise.allSettled(registrations.map(async (registration) => registration.unregister()));
    } catch {
      // A stale or inaccessible worker must not prevent the page from reloading.
    }
  }

  const cacheStorage = environment.caches;
  if (cacheStorage) {
    try {
      const names = await cacheStorage.keys();
      await Promise.allSettled(names.map(async (name) => cacheStorage.delete(name)));
    } catch {
      // Cache Storage is best-effort; the cache-busted navigation still runs.
    }
  }

  const destination = new URL(baseUrl, environment.location.href);
  destination.searchParams.set("reload", String((environment.now ?? Date.now)()));
  environment.location.replace(destination.href);
}

/** Remove only the cache-busting query after the new document loads; preserve auth parameters and the route. */
export function clearReloadQuery(location: Pick<ReloadLocation, "href">, history: ReloadHistory): boolean {
  const current = new URL(location.href);
  if (!current.searchParams.has("reload")) return false;
  current.searchParams.delete("reload");
  history.replaceState(null, "", `${current.pathname}${current.search}${current.hash}`);
  return true;
}

function browserEnvironment(): ReloadEnvironment {
  const candidateWindow: unknown = Reflect.get(globalThis, "window");
  if (!candidateWindow || typeof candidateWindow !== "object" || !("location" in candidateWindow) || !isReloadLocation(candidateWindow.location)) {
    throw new Error("App reload requires a browser window.");
  }
  const environment: ReloadEnvironment = { location: candidateWindow.location };

  const candidateNavigator: unknown = Reflect.get(globalThis, "navigator");
  if (candidateNavigator && typeof candidateNavigator === "object" && "serviceWorker" in candidateNavigator && isServiceWorker(candidateNavigator.serviceWorker)) {
    environment.serviceWorker = candidateNavigator.serviceWorker;
  }
  const candidateCaches: unknown = Reflect.get(globalThis, "caches");
  if (isCacheStorage(candidateCaches)) environment.caches = candidateCaches;
  return environment;
}

function isReloadLocation(value: unknown): value is ReloadLocation {
  return value !== null && typeof value === "object" && "href" in value && typeof value.href === "string" && "replace" in value && typeof value.replace === "function";
}

function isServiceWorker(value: unknown): value is NonNullable<ReloadEnvironment["serviceWorker"]> {
  return value !== null && typeof value === "object" && "getRegistrations" in value && typeof value.getRegistrations === "function";
}

function isCacheStorage(value: unknown): value is NonNullable<ReloadEnvironment["caches"]> {
  return value !== null && typeof value === "object" && "keys" in value && typeof value.keys === "function" && "delete" in value && typeof value.delete === "function";
}
