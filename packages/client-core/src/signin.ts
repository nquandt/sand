// The Entra sign-in of the web app (docs/ui-plan.md, phase 3, step 4): the authorization code flow with PKCE,
// with a redirect. The same method as the old page (src/web/index.html), with no MSAL dependency.
// No DOM and no framework code: the tests of the repository root run it with a fake fetch and a fake storage.

/** What `GET /v1/config` gives. All values are public. */
export interface WebConfig {
  tenantId: string;
  /** The client ID of the app registration that has the address of the web app as a SPA redirect address. */
  clientId: string;
  /** The full scope of the API, for example "api://<client ID>/sand.use". */
  scope: string;
}

export interface SignInEnv {
  /**
   * The storage of the tokens and of the PKCE verifier. The browser uses `localStorage`: an installed PWA keeps
   * its sign-in after a restart, and a redirect that opens in a second window can find the verifier.
   */
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Opens a page of Entra. The browser uses `location.assign`. */
  navigate: (url: string) => void;
  /** The address of the web app, registered in Entra, for example "https://sand.example.com/app/". */
  redirectUri: string;
  now?: () => number;
}

interface Tokens { access: string; refresh?: string; expires: number }
interface ScopedToken { access: string; expires: number }

const TOKENS = "sand.web.sign";
const SCOPED_TOKENS = `${TOKENS}.scope.`;
const SCOPED_TOKEN_INDEX = `${TOKENS}.scopes`;
const PKCE = "sand.web.pkce";
/** A token that expires in less than this time gets a refresh first. */
const MARGIN_MS = 60_000;
/** A PKCE verifier older than this is not used. */
const PKCE_MAX_AGE_MS = 15 * 60_000;
const RESTART = "sand.web.restart";
const RESTART_GAP_MS = 2 * 60_000;

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export class SignInError extends Error {}

export class EntraSignIn {
  private readonly now: () => number;
  /** One refresh at a time. Parallel requests wait for the same refresh. */
  private refreshing: Promise<string | null> | null = null;
  /** One refresh per additional scope. Parallel requests for a scope share its request. */
  private readonly scopedRefreshing = new Map<string, Promise<string | null>>();
  private rememberScope(scope: string): void {
    const stored = this.read<unknown>(SCOPED_TOKEN_INDEX);
    const scopes = Array.isArray(stored) ? stored.filter((value): value is string => typeof value === "string") : [];
    if (!scopes.includes(scope)) this.env.storage.setItem(SCOPED_TOKEN_INDEX, JSON.stringify([...scopes, scope]));
  }

  private clearScopedTokens(): void {
    const scopes = this.read<unknown>(SCOPED_TOKEN_INDEX);
    if (Array.isArray(scopes)) {
      for (const scope of scopes) {
        if (typeof scope === "string") this.env.storage.removeItem(SCOPED_TOKENS + encodeURIComponent(scope));
      }
    }
    this.env.storage.removeItem(SCOPED_TOKEN_INDEX);
  }

  private savePrimaryTokens(tokens: Tokens): void {
    const saved: Tokens = { ...tokens, refresh: tokens.refresh ?? this.read<Tokens>(TOKENS)?.refresh };
    this.env.storage.setItem(TOKENS, JSON.stringify(saved));
  }

  constructor(private readonly config: WebConfig, private readonly env: SignInEnv) {
    this.now = env.now ?? Date.now;
  }

  private get authority(): string {
    return `https://login.microsoftonline.com/${encodeURIComponent(this.config.tenantId)}/oauth2/v2.0`;
  }

  private read<T>(key: string): T | null {
    try {
      return JSON.parse(this.env.storage.getItem(key) ?? "null") as T | null;
    } catch {
      return null;
    }
  }

  /** Goes to the sign-in page of Entra. The returned promise does not resolve: the page goes away. */
  async start(): Promise<never> {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    this.env.storage.setItem(PKCE, JSON.stringify({ verifier, state, at: this.now() }));
    this.env.navigate(`${this.authority}/authorize?` + new URLSearchParams({
      client_id: this.config.clientId, response_type: "code", redirect_uri: this.env.redirectUri, response_mode: "query",
      scope: `${this.config.scope} offline_access openid profile`, state,
      code_challenge: challenge, code_challenge_method: "S256",
    }));
    return new Promise<never>(() => {});
  }

  /**
   * Completes a sign-in when the query of the address has the answer of Entra ("code" or "error").
   * Returns true when the query had an answer: then the caller removes the query from the address.
   */
  async complete(search: string): Promise<boolean> {
    const query = new URLSearchParams(search);
    if (!query.has("code") && !query.has("error")) return false;
    const pkce = this.read<{ verifier: string; state: string; at: number }>(PKCE);
    this.env.storage.removeItem(PKCE);
    if (query.has("error")) throw new SignInError(query.get("error_description") || query.get("error") || "the sign-in failed");
    if (!pkce || pkce.state !== query.get("state")) throw new SignInError("the sign-in answer does not agree with the request");
    if (this.now() - pkce.at > PKCE_MAX_AGE_MS) throw new SignInError("the sign-in request is too old");
    this.savePrimaryTokens(await this.tokenRequest({
      grant_type: "authorization_code", code: query.get("code")!, redirect_uri: this.env.redirectUri, code_verifier: pkce.verifier,
    }));
    return true;
  }


  /**
   * Removes the tokens and starts a new sign-in. Returns false, and does nothing, when a restart was less than
   * two minutes ago: if the control plane refuses each new token, the redirects must not loop.
   */
  restart(): boolean {
    const last = Number(this.env.storage.getItem(RESTART) ?? 0);
    if (this.now() - last < RESTART_GAP_MS) return false;
    this.env.storage.setItem(RESTART, String(this.now()));
    this.env.storage.removeItem(TOKENS);
    void this.start();
    return true;
  }

  /** Removes the tokens and goes to the sign-out page of Entra, which comes back to the web app. */
  signOut(): void {
    this.env.storage.removeItem(TOKENS);
    this.clearScopedTokens();
    this.env.storage.removeItem(PKCE);
    this.env.navigate(`${this.authority}/logout?` + new URLSearchParams({ post_logout_redirect_uri: this.env.redirectUri }));
  }

  private async tokenRequest(fields: Record<string, string>): Promise<Tokens> {
    const answer = await this.env.fetch(`${this.authority}/token`, {
      method: "POST", body: new URLSearchParams({ client_id: this.config.clientId, ...fields }),
    });
    const value = (await answer.json().catch(() => ({}))) as {
      access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string;
    };
    if (!answer.ok || !value.access_token) throw new SignInError(value.error_description || value.error || `the token request answered ${answer.status}`);
    const tokens: Tokens = { access: value.access_token, expires: this.now() + (value.expires_in ?? 3600) * 1000 };
    if (value.refresh_token) tokens.refresh = value.refresh_token;
    return tokens;
  }
  /** A usable access token, after a refresh if necessary. Null: the person must sign in (`start()`). */
  async token(): Promise<string | null> {
    const tokens = this.read<Tokens>(TOKENS);
    if (tokens && tokens.expires > this.now() + MARGIN_MS) return tokens.access;
    if (!tokens?.refresh) return null;
    this.refreshing ??= this.tokenRequest({
      grant_type: "refresh_token", refresh_token: tokens.refresh, scope: `${this.config.scope} offline_access`,
    }).then((updated) => {
      this.savePrimaryTokens(updated);
      return updated.access;
    }, () => {
      // Entra refused the refresh token (expired or revoked). A new sign-in gets new tokens.
      this.env.storage.removeItem(TOKENS);
      return null;
    }).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  /** A usable token for another resource, silently redeemed from this sign-in's shared refresh token. */
  async tokenFor(scope: string): Promise<string | null> {
    const key = SCOPED_TOKENS + encodeURIComponent(scope);
    const cached = this.read<ScopedToken>(key);
    if (cached?.access && cached.expires > this.now() + MARGIN_MS) return cached.access;

    const pending = this.scopedRefreshing.get(scope);
    if (pending) return pending;

    const primary = this.read<Tokens>(TOKENS);
    if (!primary?.refresh) return null;
    const request = this.tokenRequest({
      grant_type: "refresh_token", refresh_token: primary.refresh, scope: `${scope} offline_access`,
    }).then((tokens) => {
      const current = this.read<Tokens>(TOKENS);
      if (!current) return null;
      this.savePrimaryTokens({ ...current, refresh: tokens.refresh });
      this.rememberScope(scope);
      this.env.storage.setItem(key, JSON.stringify({ access: tokens.access, expires: tokens.expires } satisfies ScopedToken));
      return tokens.access;
    }).catch(() => null).finally(() => { this.scopedRefreshing.delete(scope); });
    this.scopedRefreshing.set(scope, request);
    return request;
  }

  /** True when the storage has tokens (maybe expired, with a refresh token). */
  get signedIn(): boolean {
    return this.read<Tokens>(TOKENS) !== null;
  }
}
