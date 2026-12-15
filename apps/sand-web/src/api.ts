// The API of the pages. `VITE_SAND_API=mock` gives the mock data; `VITE_SAND_API=http` gives the control plane.
// With no value, `vite dev` uses the mock and a build uses the control plane (the same origin).
import { MockApi } from "@/mock/api.ts";
import type { SandApi } from "@sand/client-core/api.ts";
import { HttpApi } from "@sand/client-core/http.ts";
import type { EntraSignIn, WebConfig } from "@sand/client-core/signin.ts";
import { setupEntraSession } from "@sand/ui-session/lib/entra-session.ts";
import { pageActivity } from "@sand/ui-session/lib/page-activity.ts";
import { userOfToken } from "@/data/persist-rules.ts";

export type { SandApi, SessionFilter } from "@sand/client-core/api.ts";

export const apiMode: "mock" | "http" = (import.meta.env.VITE_SAND_API ?? (import.meta.env.DEV ? "mock" : "http")) === "mock" ? "mock" : "http";
const baseUrl = (import.meta.env.VITE_SAND_URL ?? "").replace(/\/$/, "");

/** A token for a local test: the address "…/app/#token=<token>". It stays in the session storage of the tab. */
const DEV_TOKEN = "sand.token";

let entra: EntraSignIn | null = null;

function devToken(): string | null {
  try {
    return sessionStorage.getItem(DEV_TOKEN);
  } catch {
    return null;
  }
}

/** The access token of the person. With no usable token, the page goes to the sign-in page of Entra. */
async function token(): Promise<string | null> {
  const dev = devToken();
  if (dev) return dev;
  if (!entra) return null;
  return (await entra.token()) ?? entra.start();
}

/**
 * Prepares the sign-in before the first render. With the mock: nothing. With the control plane:
 * 1. a token in "#token=" is for a local test;
 * 2. else `GET /v1/config` gives the Entra values, the answer of Entra in the query completes a sign-in,
 *    and with no tokens the page goes to the sign-in page of Entra.
 */
export async function prepareSignIn(): Promise<void> {
  if (apiMode === "mock") return;
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("token");
  if (fromHash) {
    sessionStorage.setItem(DEV_TOKEN, fromHash);
    history.replaceState(null, "", location.pathname + location.search);
  }
  if (devToken()) return;
  const answer = await fetch(`${baseUrl}/v1/config`);
  if (!answer.ok) throw new Error(`The service has no web sign-in: GET /v1/config answered ${answer.status}. Set SAND_WEB_CLIENT_ID on the service.`);
  const config = (await answer.json()) as WebConfig;
  entra = (await setupEntraSession({
    primary: { config, storage: localStorage },
    env: {
      fetch: (url, init) => fetch(url, init),
      navigate: (url) => location.assign(url),
      redirectUri: location.origin + import.meta.env.BASE_URL,
    },
    search: location.search,
    cleanUrl: location.pathname,
    replaceUrl: (url) => history.replaceState(null, "", url),
  })).primary;
  if (!entra.signedIn) await entra.start();
}

/**
 * The person of this page, for the buster of the persisted query cache: the `oid` of the access token. It asks for
 * no new sign-in. The mock: "mock".
 */
export async function currentUser(): Promise<string> {
  if (apiMode === "mock") return "mock";
  const current = devToken() ?? (await entra?.token().catch(() => null)) ?? null;
  return userOfToken(current);
}

function choose(): SandApi {
  if (apiMode === "mock") return new MockApi();
  return new HttpApi({
    baseUrl,
    token,
    // A hidden or unused page keeps no stream open, thus the control plane can scale to zero.
    activity: pageActivity,
    onSignOut: () => {
      try {
        sessionStorage.removeItem(DEV_TOKEN);
      } catch {
        // No storage: nothing to clear.
      }
      entra?.signOut();
    },
    // Entra gave the token, but the control plane refused it (for example a token for an old configuration).
    // A new sign-in gets a new token. A local test token stays: the page shows the error.
    onUnauthorized: () => {
      if (entra && !devToken()) entra.restart();
    },
  });
}

export const api: SandApi = choose();
