/**
 * The credentials of the feeds that the control plane holds for agent work and shared access (docs/package-feeds.md,
 * section 6): a token of a managed identity assigned to the control plane, and a Key Vault secret of the deployment.
 * Only a cloud deployment has them. A value stays in memory only; no message holds it.
 */

import { AZURE_DEVOPS_RESOURCE } from "./azure-devops.ts";

export interface FeedTokens {
  /** An Azure DevOps (Azure Artifacts) access token of the managed identity with this client ID. */
  managedIdentity(clientId: string): Promise<string>;
  /** The value of the Key Vault secret with this name. */
  secret(name: string): Promise<string>;
}

/** The control plane could not get a credential. The message names the source, never a value. */
export class FeedTokenError extends Error {}

/** A source of access tokens, as `@azure/identity` gives it. */
export interface FeedTokenSource {
  getToken(scope: string, options?: { abortSignal?: AbortSignal }): Promise<{ token: string; expiresOnTimestamp: number } | null>;
}

/** A token is used until this long before its end, as the Git tokens. */
const REFRESH_AHEAD_MS = 10 * 60 * 1000;
/** A secret is kept this long (section 6). */
const SECRET_KEEP_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30_000;
const NAME = /^[0-9A-Za-z-]{1,127}$/;

/** Values by key, each until its end; two requests at the same time make one load. A failed load is not kept. */
class Kept {
  private readonly values = new Map<string, { value: string; until: number }>();
  private readonly pending = new Map<string, Promise<string>>();
  constructor(private readonly now: () => number) {}

  get(key: string, load: () => Promise<{ value: string; until: number }>): Promise<string> {
    const kept = this.values.get(key);
    if (kept && kept.until > this.now()) return Promise.resolve(kept.value);
    let pending = this.pending.get(key);
    if (!pending) {
      pending = load()
        .then((loaded) => {
          this.values.set(key, loaded);
          return loaded.value;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    return pending;
  }
}

export interface CloudFeedTokensOptions {
  /** A token source of the managed identity with this client ID (`new ManagedIdentityCredential({ clientId })`). */
  identity: (clientId: string) => FeedTokenSource;
  /** The URL of the Key Vault of the deployment: "https://<vault>.vault.azure.net/". Not there: no secret source. */
  vault?: string;
  /** A token of the identity of the control plane for Key Vault. */
  vaultToken?: () => Promise<string>;
  fetch?: typeof fetch;
  now?: () => number;
}

/** The managed identities and the Key Vault of a cloud deployment. */
export class CloudFeedTokens implements FeedTokens {
  private readonly tokens: Kept;
  private readonly secrets: Kept;
  private readonly sources = new Map<string, FeedTokenSource>();
  private readonly fetch: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: CloudFeedTokensOptions) {
    this.now = options.now ?? Date.now;
    this.fetch = options.fetch ?? fetch;
    this.tokens = new Kept(this.now);
    this.secrets = new Kept(this.now);
  }

  managedIdentity(clientId: string): Promise<string> {
    return this.tokens.get(clientId, async () => {
      let source = this.sources.get(clientId);
      if (!source) this.sources.set(clientId, (source = this.options.identity(clientId)));
      let answer: { token: string; expiresOnTimestamp: number } | null;
      try {
        answer = await source.getToken(`${AZURE_DEVOPS_RESOURCE}/.default`, { abortSignal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      } catch (error) {
        // A new source next time: the old one can hold a refused token in its memory.
        this.sources.delete(clientId);
        throw new FeedTokenError(`no token of the managed identity ${clientId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!answer?.token) throw new FeedTokenError(`no token of the managed identity ${clientId}`);
      return { value: answer.token, until: answer.expiresOnTimestamp - REFRESH_AHEAD_MS };
    });
  }

  secret(name: string): Promise<string> {
    return this.secrets.get(name, async () => {
      const { vault, vaultToken } = this.options;
      if (!vault || !vaultToken) throw new FeedTokenError("this control plane has no Key Vault for feed secrets");
      if (!NAME.test(name)) throw new FeedTokenError(`"${name}" is not a Key Vault secret name`);
      const url = new URL(`secrets/${name}?api-version=7.4`, vault.endsWith("/") ? vault : `${vault}/`);
      let answer: Response;
      try {
        answer = await this.fetch(url, {
          headers: { authorization: `Bearer ${await vaultToken()}`, accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch (error) {
        throw new FeedTokenError(`no answer from Key Vault for the secret "${name}": ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!answer.ok) {
        await answer.body?.cancel().catch(() => {});
        throw new FeedTokenError(`Key Vault refused the secret "${name}": HTTP ${answer.status}`);
      }
      const body = (await answer.json().catch(() => null)) as { value?: unknown } | null;
      if (typeof body?.value !== "string" || !body.value) throw new FeedTokenError(`the Key Vault secret "${name}" has no value`);
      return { value: body.value, until: this.now() + SECRET_KEEP_MS };
    });
  }
}
