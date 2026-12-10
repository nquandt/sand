import { AuthStorage } from "@oh-my-pi/pi-ai";
import { createAuthGatewayRouter, type AuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { getBundledModels } from "@oh-my-pi/pi-catalog";
import { githubCopilotModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { OmpLogin } from "./providers/omp.ts";

/**
 * The model gateway (requirement INF-7): an agent in a sandbox sends a model
 * request with its sandbox token, and the service adds the provider login of
 * the engineer. Thus the login does not go into the sandbox.
 *
 * The gateway speaks the usual formats (`/v1/chat/completions`,
 * `/v1/messages`, `/v1/responses`), thus each harness that accepts a custom
 * base address can use it.
 *
 * The request rules of each provider come from the OMP library. Each user has
 * a separate router with a separate storage in memory. No storage holds the
 * logins of two users.
 */

export interface GatewayLogin {
  provider: string;
  login: OmpLogin;
  /** Changes when the stored login changes. */
  version: string;
}

/** The tokens of one model request that is complete. */
export interface GatewayUsage {
  userId: string;
  /** "sandbox:<id>" or "user:<id>". */
  peer: string;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The price of the tokens at the list price of the provider, in USD. */
  costUsd: number;
}

/** One model that a person can select: "<provider>/<model>". */
export interface CatalogModel {
  id: string;
  provider: string;
  label: string;
}

/**
 * The models that the logins of a person can use. `source` tells where the list of a provider comes from:
 * "account" (the provider said which models the account can use) or "bundled" (the catalog of the OMP library;
 * the provider has no list for each account). `errors`: the providers whose list failed.
 */
export interface ModelCatalog {
  models: CatalogModel[];
  source: Record<string, "account" | "bundled">;
  errors: { provider: string; message: string }[];
}

export interface Gateway {
  /** The service sets this. The gateway calls it one time for each request that used tokens. */
  onUsage?: (usage: GatewayUsage) => void;
  handle(userId: string, logins: GatewayLogin[], request: Request, peer: string): Promise<Response>;
  /** The models that the logins of the person can use. */
  models?(userId: string, logins: GatewayLogin[]): Promise<ModelCatalog>;
  close(): void;
}

export interface OmpGatewayOptions {
  /** The transport to the providers. A test gives a fake. */
  fetch?: typeof fetch;
  /** The maximum number of users with a router in memory. */
  maxUsers?: number;
  /** The time that the gateway keeps the model list of an account. Default 10 minutes. */
  entitlementMs?: number;
}

/** The models of one provider that the account can use, from the provider. Null ids: not known (use the catalog). */
interface Entitlement {
  at: number;
  ids: Set<string> | null;
  labels: Map<string, string>;
  error?: string;
}

interface Entry {
  version: string;
  router: AuthGatewayRouter;
  storage: AuthStorage;
  logins: GatewayLogin[];
  entitlements: Map<string, Entitlement>;
  /** The models that the provider refused for this account in a request ("provider/model"), with the reason. */
  denied: Map<string, string>;
}

/**
 * The error codes of GitHub Copilot for a model that the account, the organization policy, or the client
 * integration cannot use. The gateway does not try a different integration identity: it removes the model from the
 * list of the person, thus the person selects a model that the policy allows.
 */
const DENIED_MODEL_CODES = /model_not_available_for_integrator|model_not_supported|model_not_available|model_access_denied/;

/** A Copilot `/models` record that the account cannot select: hidden from the picker, or disabled by a policy. */
function copilotBlocked(record: Record<string, any>): boolean {
  if (record.model_picker_enabled === false) return true;
  const state = record.policy?.state;
  return typeof state === "string" && state !== "enabled";
}

function urlOf(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/**
 * The copy in memory never gets the real refresh token. The refresh job of
 * the service is the only code that refreshes, thus a rotation of the refresh
 * token cannot get lost.
 */
const NO_REFRESH = "held-by-the-sand-control-plane";

const PEER_HEADER = "x-omp-install-id";

export class OmpGateway implements Gateway {
  private readonly users = new Map<string, Entry>();
  onUsage?: (usage: GatewayUsage) => void;

  constructor(private readonly options: OmpGatewayOptions = {}) {}

  async handle(userId: string, logins: GatewayLogin[], request: Request, peer: string): Promise<Response> {
    const entry = await this.entry(userId, logins);
    // The resolver below is synchronous: load the model list of the account first (cached).
    await this.refreshEntitlements(entry).catch(() => undefined);
    // The library gives this header back in the usage of the request. Thus the
    // usage record knows the sandbox, also with many requests at the same time.
    // Do not make a second Request here: a copy of a request with a large body stream gets no data.
    request.headers.set(PEER_HEADER, peer);
    return entry.router.route(request, peer);
  }

  async models(userId: string, logins: GatewayLogin[]): Promise<ModelCatalog> {
    const entry = await this.entry(userId, logins);
    await this.refreshEntitlements(entry);
    const catalog: ModelCatalog = { models: [], source: {}, errors: [] };
    for (const { provider } of entry.logins) {
      const known = entry.entitlements.get(provider);
      if (known?.error) catalog.errors.push({ provider, message: known.error });
      catalog.source[provider] = known?.ids ? "account" : "bundled";
      for (const model of this.usable(entry, provider)) {
        catalog.models.push({ id: `${provider}/${model.id}`, provider, label: known?.labels.get(model.id) ?? model.name ?? model.id });
      }
    }
    return catalog;
  }

  close(): void {
    for (const entry of this.users.values()) this.drop(entry);
    this.users.clear();
  }

  private async entry(userId: string, logins: GatewayLogin[]): Promise<Entry> {
    const version = logins
      .map((login) => `${login.provider}@${login.version}`)
      .sort()
      .join(",");
    const current = this.users.get(userId);
    if (current?.version === version) {
      // Move the user to the end: the first entry is always the oldest.
      this.users.delete(userId);
      this.users.set(userId, current);
      return current;
    }
    if (current) this.drop(current);

    const storage = await AuthStorage.create(":memory:");
    for (const { provider, login } of logins) {
      await storage.credentials.upsert(provider, { ...login, type: "oauth", refresh: NO_REFRESH } as never);
    }
    // The library reports the tokens of each request to the storage. Send them to the service.
    storage.usage.observe = (observed) => {
      try {
        this.onUsage?.({
          userId,
          peer: observed.client?.installId ?? `user:${userId}`,
          provider: observed.provider,
          model: observed.model,
          input: observed.usage.input,
          output: observed.usage.output,
          cacheRead: observed.usage.cacheRead,
          cacheWrite: observed.usage.cacheWrite,
          costUsd: observed.costUsd ?? 0,
        });
      } catch (error) {
        console.error(`the usage record failed: ${error instanceof Error && error.name === "AbortError" ? "upstream fetch was aborted" : error instanceof Error ? error.message : "unknown error"}`);
      }
    };
    const providers = logins.map((login) => login.provider);
    const entry: Entry = { version, router: undefined as never, storage, logins, entitlements: new Map(), denied: new Map() };
    // Only the models that the account can use: not a model that the provider refused, and for a provider with a
    // list for each account (GitHub Copilot), only the models of that list.
    const models = () => providers.flatMap((provider) => this.usable(entry, provider));
    entry.router = createAuthGatewayRouter({
      storage,
      fetch: this.watchDenials(entry) as never,
      listModels: models,
      // "provider/model" or only "model". Only the providers with a login of this user are there.
      resolveModel: (id) =>
        models().find((model) => `${model.provider}/${model.id}` === id) ?? models().find((model) => model.id === id),
    });
    this.users.set(userId, entry);

    const limit = this.options.maxUsers ?? 200;
    while (this.users.size > limit) {
      const [oldest, old] = this.users.entries().next().value!;
      this.drop(old);
      this.users.delete(oldest);
    }
    return entry;
  }

  /** The catalog models of a provider that the account can use. */
  private usable(entry: Entry, provider: string) {
    const ids = entry.entitlements.get(provider)?.ids;
    return getBundledModels(provider as never).filter(
      (model) => !entry.denied.has(`${provider}/${model.id}`) && (!ids || ids.has(model.id)),
    );
  }

  /** Ask GitHub Copilot which models the account can use. Other providers have no such list: they use the catalog. */
  private async refreshEntitlements(entry: Entry): Promise<void> {
    const ttl = this.options.entitlementMs ?? 10 * 60 * 1000;
    const now = Date.now();
    await Promise.all(entry.logins.map(async ({ provider, login }) => {
      if (provider !== "github-copilot") return;
      const known = entry.entitlements.get(provider);
      if (known && now - known.at < ttl) return;
      const blocked = new Set<string>();
      const base = this.options.fetch ?? fetch;
      // Read the raw `/models` answer: the list of the library has no policy fields.
      const watch = (async (input: string | URL | Request, init?: RequestInit) => {
        const response = await base(input as never, init);
        if (response.ok && /\/models(\?|$)/.test(urlOf(input))) {
          try {
            const body = (await response.clone().json()) as { data?: Record<string, any>[] };
            for (const record of body.data ?? []) if (typeof record.id === "string" && copilotBlocked(record)) blocked.add(record.id);
          } catch {
            // Not JSON: the library reports the error.
          }
        }
        return response;
      }) as typeof fetch;
      try {
        const apiKey = JSON.stringify({ token: login.access, enterpriseUrl: login.enterpriseUrl, apiEndpoint: login.apiEndpoint });
        const options = githubCopilotModelManagerOptions({ apiKey, fetch: watch as never });
        const found = (await options.fetchDynamicModels?.()) ?? null;
        if (!found) throw new Error("the provider gave no model list");
        const ids = new Set<string>();
        const labels = new Map<string, string>();
        for (const model of found) {
          if (blocked.has(model.id)) continue;
          ids.add(model.id);
          if (model.name) labels.set(model.id, model.name);
        }
        entry.entitlements.set(provider, { at: now, ids, labels });
      } catch (error) {
        // Keep the last good list. With no list, the catalog stays, and the error goes to the person.
        const message = error instanceof Error ? error.message : String(error);
        entry.entitlements.set(provider, { at: now, ids: known?.ids ?? null, labels: known?.labels ?? new Map(), error: message });
      }
    }));
  }

  /**
   * The transport to the providers. A provider answer that refuses a model for the account (for example GitHub
   * Copilot `model_not_available_for_integrator`) removes the model from the list of the person.
   */
  private watchDenials(entry: Entry): typeof fetch {
    const base = this.options.fetch ?? fetch;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await base(input as never, init);
      if (response.status !== 400 && response.status !== 403) return response;
      try {
        const code = DENIED_MODEL_CODES.exec(await response.clone().text())?.[0];
        if (!code) return response;
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { model?: unknown }) : {};
        const provider = /githubcopilot\.com|copilot/i.test(urlOf(input)) ? "github-copilot" : null;
        if (provider && typeof body.model === "string") entry.denied.set(`${provider}/${body.model}`, code);
      } catch {
        // An answer that is not text: no change.
      }
      return response;
    }) as typeof fetch;
  }

  private drop(entry: Entry): void {
    entry.router.close();
    entry.storage.close();
  }
}
