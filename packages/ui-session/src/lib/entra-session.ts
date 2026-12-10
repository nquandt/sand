import { EntraSignIn, type SignInEnv, type WebConfig } from "@sand/client-core/signin.ts";

export type SignInStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function namespacedStorage(storage: SignInStorage, prefix: string): SignInStorage {
  return {
    getItem: (key) => storage.getItem(prefix + key),
    setItem: (key, value) => storage.setItem(prefix + key, value),
    removeItem: (key) => storage.removeItem(prefix + key),
  };
}

export function pendingEntraState(storage: Pick<Storage, "getItem">): string | null {
  try {
    const stored = JSON.parse(storage.getItem("sand.web.pkce") ?? "null") as { state?: unknown } | null;
    return typeof stored?.state === "string" ? stored.state : null;
  } catch {
    return null;
  }
}

export async function setupEntraSession({
  primary,
  secondary,
  env,
  search,
  cleanUrl,
  replaceUrl,
}: {
  primary: { config: WebConfig; storage: SignInStorage };
  secondary?: { config: WebConfig; storage: SignInStorage };
  env: Omit<SignInEnv, "storage">;
  search: string;
  cleanUrl: string;
  replaceUrl: (url: string) => void;
}): Promise<{ primary: EntraSignIn; secondary: EntraSignIn | null }> {
  const mainSignIn = new EntraSignIn(primary.config, { ...env, storage: primary.storage });
  const secondarySignIn = secondary ? new EntraSignIn(secondary.config, { ...env, storage: secondary.storage }) : null;
  const query = new URLSearchParams(search);

  if (secondarySignIn && (query.has("code") || query.has("error"))) {
    const state = query.get("state");
    if (state && state === pendingEntraState(secondary!.storage)) await secondarySignIn.complete(search);
    else if (state && state === pendingEntraState(primary.storage)) await mainSignIn.complete(search);
    else throw new Error("The Entra response does not match a sign-in request of this app.");
    replaceUrl(cleanUrl);
  } else if (await mainSignIn.complete(search)) {
    replaceUrl(cleanUrl);
  }

  return { primary: mainSignIn, secondary: secondarySignIn };
}
