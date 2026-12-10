import { createHash } from "node:crypto";
import { type GitPolicy, repositoryName } from "./agents.ts";

/**
 * The installation tokens of a GitHub App (see docs/git.md, "Unattended work").
 *
 * A sandbox whose agent identity has a Git policy gets no login of an engineer.
 * The control plane makes an installation token of the GitHub App for it. The
 * token request gives only the repositories of the policy and the access of
 * the policy, thus GitHub itself limits the token.
 *
 * The private key of the App is a Key Vault key that cannot be exported. The
 * control plane never holds it: it sends the digest of the App JWT to Key Vault,
 * and Key Vault signs it.
 */

/** Signs data with RS256 (RSASSA-PKCS1-v1_5 with SHA-256). */
export interface AppSigner {
  sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
}

/** A failure of a token request. The message is safe to show to the sandbox: it has no token. */
export class GitAppError extends Error {
  constructor(
    message: string,
    /** 403: GitHub or Key Vault refused. 502: no answer. */
    readonly status: 403 | 502 = 403,
    /** The HTTP status of the answer of GitHub to a token request, if GitHub refused it. */
    readonly upstream?: number,
  ) {
    super(message);
  }
}

export const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** A signer with a key in the memory (WebCrypto). For tests and for a control plane on the computer of an engineer. */
export class CryptoKeySigner implements AppSigner {
  constructor(private readonly key: CryptoKey) {}

  async sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", this.key, data));
  }
}

/**
 * Read the identifier of a Key Vault key: "https://<vault>.vault.azure.net/keys/<name>/<version>".
 * The version is optional, but recommended: with no version, Key Vault uses the current version.
 */
export function parseKeyVaultKeyId(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error("the Key Vault key identifier is not a URL");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password || !/^\/keys\/[A-Za-z0-9-]{1,127}(\/[0-9a-f]{32})?$/.test(path)) {
    throw new Error('the Key Vault key identifier must be "https://<vault>/keys/<name>/<version>"');
  }
  return `${url.origin}${path}`;
}

export interface KeyVaultSignerOptions {
  /** The identifier of the key (see parseKeyVaultKeyId). */
  keyId: string;
  /** An access token of the identity of the control plane for "https://vault.azure.net". */
  token: () => Promise<string>;
  fetch?: typeof fetch;
}

/** Every fetch to Key Vault and to the GitHub API stops after this long. The error text holds no token. */
const FETCH_TIMEOUT_MS = 30_000;

/** True when `AbortSignal.timeout` ended the request. */
function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** The scope of the access token for Key Vault. */
export const KEY_VAULT_SCOPE = "https://vault.azure.net/.default";

/**
 * Signs with the Key Vault operation "sign". The key cannot be exported, thus only Key Vault
 * holds it. The identity of the control plane needs the role "Key Vault Crypto User" on the key.
 */
export class KeyVaultSigner implements AppSigner {
  private readonly keyId: string;
  private readonly send: typeof fetch;

  constructor(private readonly options: KeyVaultSignerOptions) {
    this.keyId = parseKeyVaultKeyId(options.keyId);
    this.send = options.fetch ?? fetch;
  }

  async sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    let response: Response;
    try {
      response = await this.send(`${this.keyId}/sign?api-version=7.4`, {
        method: "POST",
        headers: { authorization: `Bearer ${await this.options.token()}`, "content-type": "application/json" },
        body: JSON.stringify({ alg: "RS256", value: base64url(digest) }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (isTimeout(error)) throw new GitAppError(`Key Vault did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds`, 502);
      throw new GitAppError(`no answer from Key Vault: ${error instanceof Error ? error.message : error}`, 502);
    }
    const answer = (await response.json().catch(() => ({}))) as { value?: string; error?: { code?: string } };
    if (!response.ok || typeof answer.value !== "string") {
      throw new GitAppError(`Key Vault refused to sign: HTTP ${response.status} ${answer.error?.code ?? ""}`.trim(), 502);
    }
    return new Uint8Array(Buffer.from(answer.value, "base64url"));
  }
}

const APP_ID = /^(?:[0-9]{1,20}|Iv[0-9A-Za-z._-]{1,60})$/;

/** True if the text is the number of a GitHub App or its client ID. */
export function isGitHubAppId(text: string): boolean {
  return APP_ID.test(text);
}

/** The App JWT stays valid for this time. GitHub accepts 10 minutes at most. */
const JWT_SECONDS = 9 * 60;
/** "iat" is this time in the past, for a difference of the clocks. */
const JWT_SKEW_SECONDS = 60;

/**
 * The JWT of the App (RS256). "iss" is the App ID or the client ID of the App, as text.
 */
export async function appJwt(appId: string, signer: AppSigner, now: Date): Promise<{ jwt: string; expires: number }> {
  if (!APP_ID.test(appId)) throw new Error("the GitHub App ID must be the number of the App or its client ID");
  const seconds = Math.floor(now.getTime() / 1000);
  const encode = (value: object) => base64url(new TextEncoder().encode(JSON.stringify(value)));
  const expires = seconds + JWT_SECONDS;
  const input = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - JWT_SKEW_SECONDS,
    exp: expires,
    iss: appId,
  })}`;
  const signature = await signer.sign(new TextEncoder().encode(input));
  return { jwt: `${input}.${base64url(signature)}`, expires };
}

export interface InstallationToken {
  token: string;
  /** Milliseconds since 1970. */
  expiresAt: number;
  installationId: number;
}

export interface GitHubAppOptions {
  /** The App ID, or the client ID of the App. */
  appId: string;
  signer: AppSigner;
  /** The address of the REST API. Default "https://api.github.com". A GitHub Enterprise Server: "https://<host>/api/v3". */
  api?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  /** The longest one token request chain (installation, token, App JWT) may run, in ms. Default 40 s. */
  deadlineMs?: number;
}

/** Get a new installation token when the token in the memory ends in less than this time. */
const RENEW_AHEAD_MS = 5 * 60 * 1000;
/** Make a new App JWT when the JWT in the memory ends in less than this time. */
const JWT_RENEW_AHEAD_SECONDS = 60;
/** After GitHub refused a token for all policy repositories of an owner, use tokens for one repository for this time. */
export const NARROW_MS = 10 * 60 * 1000;

/**
 * The longest a token request chain may run (installation lookup, token request, permission lookup, signing). A stuck
 * call (Entra, Key Vault) then fails, and its promise leaves the cache, so the next call tries again.
 */
const DEFAULT_DEADLINE_MS = 40_000;

/** Bound tokens and fallback keys across repositories and identities. */
const MAX_APP_TOKEN_CACHE_ENTRIES = 1024;

/** Rejects with a GitAppError when `promise` is not done in `ms`. The late result is ignored. */
function bounded<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new GitAppError(`${what} did not finish within ${Math.round(ms / 1000)} seconds`, 502)), ms);
  });
  promise.catch(() => undefined);
  return Promise.race([promise, stop]).finally(() => clearTimeout(timer));
}

const basicAuthorization = (token: string) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

/**
 * The installation tokens of one App for the agent identities. One App serves many identities.
 * The memory holds each token for one App, one identity, one owner and one policy. An owner
 * (a GitHub account) has one installation of the App at most, thus this is also one
 * installation. Each App has its own instance, with its own signer, App JWT and tokens.
 * The token never goes to a log or to an answer of the control plane.
 */
export class GitHubApp {
  private readonly api: string;
  private readonly send: typeof fetch;
  private readonly now: () => Date;
  private readonly cache = new Map<string, Promise<InstallationToken>>();
  /** The token keys for which GitHub refused all repositories, and the time (ms) until which tokens have one repository. */
  private readonly narrow = new Map<string, number>();
  private jwt: Promise<{ jwt: string; expires: number }> | null = null;

  constructor(private readonly options: GitHubAppOptions) {
    if (!APP_ID.test(options.appId)) throw new Error("the GitHub App ID must be the number of the App or its client ID");
    this.api = (options.api ?? "https://api.github.com").replace(/\/+$/, "");
    this.send = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  /** The value of the "Authorization" header for a Git request. The same form as the user token. */
  async authorization(identity: string, repository: string, policy: GitPolicy): Promise<string> {
    const { token } = await this.token(identity, repository, policy);
    return basicAuthorization(token);
  }

  /**
   * The Git host refused the token in this "Authorization" header (401): remove it from the memory.
   * The next request then gets a new token. A token can stop before its end, for example when an
   * administrator removes the installation or a repository from it.
   */
  async refused(authorization: string): Promise<void> {
    for (const [key, entry] of [...this.cache]) {
      const held = await entry.catch(() => null);
      if (held && basicAuthorization(held.token) === authorization && this.cache.get(key) === entry) this.cache.delete(key);
    }
  }

  /**
   * An installation token for the repository. The token has all repositories of the policy that
   * have the same owner, and the access of the policy. The caller must check the policy first.
   *
   * If GitHub refuses the token for all these repositories (422, or 404: for example, the App is not
   * installed on one of them), the token has only the requested repository. Thus one bad repository
   * does not stop the other repositories. For NARROW_MS after such a refusal, the tokens for this
   * policy and owner have one repository each, with no new request for all repositories.
   */
  token(identity: string, repository: string, policy: GitPolicy): Promise<InstallationToken> {
    const name = repositoryName(repository);
    if (!name) return Promise.reject(new GitAppError(`"${repository}" is not a repository name`));
    const owner = name.split("/")[0]!.toLowerCase();
    const names = policy.repositories.filter((item) => item.split("/")[0]!.toLowerCase() === owner).map((item) => item.split("/")[1]!);
    if (!names.some((item) => item.toLowerCase() === name.split("/")[1]!.toLowerCase())) {
      return Promise.reject(new GitAppError(`"${repository}" is not in the policy`));
    }
    const hash = createHash("sha256").update(JSON.stringify([names.map((item) => item.toLowerCase()).sort(), policy.access])).digest("hex");
    // The key has the App: a token of one App never serves a policy of a different App.
    const key = `${this.options.appId}\n${identity}\n${owner}\n${hash}`;
    const one = () => this.cached(`${key}\n${name.toLowerCase()}`, () => this.request(name, [name.split("/")[1]!], policy.access));
    if (names.length === 1) return this.cached(key, () => this.request(name, names, policy.access));
    const now = this.now().getTime();
    const until = this.narrow.get(key);
    if (until !== undefined) {
      if (until > now) {
        this.narrow.delete(key);
        this.narrow.set(key, until);
        return one();
      }
      this.narrow.delete(key);
    }
    return this.cached(key, () => this.request(name, names, policy.access)).catch((error: unknown) => {
      if (!(error instanceof GitAppError) || (error.upstream !== 422 && error.upstream !== 404)) throw error;
      this.narrow.delete(key);
      this.narrow.set(key, now + NARROW_MS);
      if (this.narrow.size > MAX_APP_TOKEN_CACHE_ENTRIES) {
        const oldest = this.narrow.keys().next().value as string | undefined;
        if (oldest !== undefined) this.narrow.delete(oldest);
      }
      return one();
    });

  }

  /** One request at a time for each key, and no new request while the token is fresh. */
  private cached(key: string, make: () => Promise<InstallationToken>): Promise<InstallationToken> {
    // Each call waits for the call before it. Thus two calls at the same time make one request.
    const before: Promise<InstallationToken | null> = this.cache.get(key)?.catch(() => null) ?? Promise.resolve(null);
    const next = before.then((held) =>
      held && held.expiresAt - this.now().getTime() > RENEW_AHEAD_MS ? held : bounded(make(), this.options.deadlineMs ?? DEFAULT_DEADLINE_MS, "the GitHub token request"),
    );
    this.cache.delete(key);
    this.cache.set(key, next);
    if (this.cache.size > MAX_APP_TOKEN_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    next.catch(() => {
      if (this.cache.get(key) === next) this.cache.delete(key);
    });
    return next;
  }

  private appJwt(): Promise<string> {
    const seconds = this.now().getTime() / 1000;
    const before = this.jwt?.catch(() => null) ?? Promise.resolve(null);
    const next = before.then((held) =>
      held && held.expires - seconds > JWT_RENEW_AHEAD_SECONDS
        ? held
        : bounded(appJwt(this.options.appId, this.options.signer, this.now()), this.options.deadlineMs ?? DEFAULT_DEADLINE_MS, "signing the App JWT"),
    );
    this.jwt = next;
    next.catch(() => {
      if (this.jwt === next) this.jwt = null;
    });
    return next.then((value) => value.jwt);
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const jwt = await this.appJwt();
    try {
      return await this.send(`${this.api}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${jwt}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "sand-control-plane",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (isTimeout(error)) throw new GitAppError(`the GitHub API did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds`, 502);
      throw new GitAppError(`no answer from the GitHub API: ${error instanceof Error ? error.message : error}`, 502);
    }
  }

  private async request(repository: string, names: string[], access: GitPolicy["access"]): Promise<InstallationToken> {
    const found = await this.call("GET", `/repos/${repository}/installation`);
    const installation = (await found.json().catch(() => ({}))) as { id?: unknown };
    if (!found.ok || typeof installation.id !== "number") {
      throw new GitAppError(`the GitHub App is not installed on ${repository} (HTTP ${found.status})`);
    }
    const made = await this.call("POST", `/app/installations/${installation.id}/access_tokens`, {
      repositories: names,
      permissions: { contents: access },
    });
    const answer = (await made.json().catch(() => ({}))) as { token?: unknown; expires_at?: unknown };
    const expiresAt = typeof answer.expires_at === "string" ? Date.parse(answer.expires_at) : NaN;
    if (!made.ok || typeof answer.token !== "string" || !answer.token || Number.isNaN(expiresAt)) {
      // Only the status: the answer of GitHub can name the repositories, but never has a token for an error.
      throw new GitAppError(`GitHub refused the installation token for ${repository} (HTTP ${made.status})`, 403, made.ok ? undefined : made.status);
    }
    return { token: answer.token, expiresAt, installationId: installation.id };
  }
}
