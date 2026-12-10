// The main script name contains Vite's content hash. Comparing it with a fresh index.html detects a deploy even
// when the package version did not change. Development script names are intentionally not treated as builds.
export function mainScript(html: string): string | null {
  return /<script\b[^>]*\bsrc="([^"]*\/assets\/[^\"]+\.js)"/.exec(html)?.[1] ?? null;
}

/** True when the service has a different web build than the page that runs. False when the check is not possible. */
export async function newBuild(loaded: string | null, get: () => Promise<string>): Promise<boolean> {
  if (!loaded) return false;
  try {
    const now = mainScript(await get());
    return now !== null && now !== loaded;
  } catch {
    return false;
  }
}

/** The main module script loaded by this page, or null in development. */
export function loadedMainScript(): string | null {
  const documentLike: unknown = Reflect.get(globalThis, "document");
  if (!documentLike || typeof documentLike !== "object" || !("querySelector" in documentLike) || typeof documentLike.querySelector !== "function") return null;
  const script = documentLike.querySelector('script[type="module"][src*="/assets/"]');
  if (!script || typeof script !== "object" || !("getAttribute" in script) || typeof script.getAttribute !== "function") return null;
  const source = script.getAttribute("src");
  return typeof source === "string" ? source : null;
}

/** The first eight characters of the Vite hash in an asset script URL, or null in development. */
export function mainScriptHash(script: string | null): string | null {
  if (!script) return null;
  const file = script.split(/[?#]/, 1)[0]?.split("/").at(-1) ?? "";
  return /-([A-Za-z0-9_-]{8,})\.js$/.exec(file)?.[1]?.slice(0, 8) ?? null;
}
