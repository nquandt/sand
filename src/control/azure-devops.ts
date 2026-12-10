import type { GitPolicy } from "./agents.ts";
import { GitAppError } from "./github-app.ts";
import type { GitAccount, GitAppCredential, GitHost, GitRewrite } from "./git.ts";
import { LoginExpired, type LoginContext, type LoginPrompt, type LoginResult, type StartedLogin } from "./provider.ts";

/**
 * Azure DevOps (ADO) as a Git host (see docs/azure-devops-design.md).
 *
 * The login is an Entra user token for Azure DevOps. The control plane gets it with the on-behalf-of (OBO) flow
 * from the Entra token that the CLI or the web app sends with `POST /v1/logins/azure-devops/start`: no browser
 * step. If Entra refuses the OBO grant (for example a Conditional Access policy that needs an interaction, or
 * no consent), the login falls back to the device code flow of the public client of the sand CLI.
 *
 * The control plane keeps the access token and the refresh token sealed, as the GitHub login. The sandbox gets
 * neither. Git in the sandbox sends its requests to `/git/dev.azure.com/<org>/...` of the proxy.
 */

/** The application ID of Azure DevOps in Entra. */
export const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
/** The delegated scope for Git and the REST API of ADO, and a refresh token. */
export const AZURE_DEVOPS_SCOPE = `${AZURE_DEVOPS_RESOURCE}/user_impersonation offline_access`;

const JWT_BEARER = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const OBO_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** Refresh this long before the access token ends. An Entra access token lives about 60 to 90 minutes. */
const REFRESH_AHEAD_MS = 10 * 60 * 1000;

/** An ADO organization name: letters, digits and hyphens, 1 to 50, not starting or ending with a hyphen. */
export const ORGANIZATION_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;

export interface AzureDevOpsLogin {
  access: string;
  refresh: string;
  /** Milliseconds since 1970. */
  expires: number;
  /** The Entra client that got the refresh token, thus the client of each refresh. */
  via: "obo" | "device";
}

export interface AzureDevOpsOptions {
  tenantId: string;
  /** The client ID of the API of sand (SAND_ENTRA_CLIENT_ID): the audience of the tokens that the CLI and the web app send. */
  clientId: string;
  /** The credential of that client: a token of the managed identity of the control plane for "api://AzureADTokenExchange". */
  assertion: () => Promise<string>;
  /** The public client of the sand CLI (SAND_CLI_CLIENT_ID), for the device code fallback. Not there: no fallback. */
  publicClientId?: string;
  /** The organizations that the proxy serves (SAND_AZURE_DEVOPS_ORGS). A request for another organization gets 404. */
  organizations: string[];
  /**
   * The default credential of the agent identities with a Git policy for Azure DevOps: a managed identity of the
   * control plane (SAND_AZURE_DEVOPS_GIT_CLIENT_ID). Not there: only policies with a named credential work.
   */
  app?: GitAppCredential;
  /** The named credentials ("gitApps" with "managedIdentity"), by name. A Git policy with "app" uses one of them. */
  apps?: Record<string, GitAppCredential>;
  /** For tests. Default: "https://login.microsoftonline.com". */
  authority?: string;
  /** For tests. Default: "https://dev.azure.com". */
  upstream?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** Read SAND_AZURE_DEVOPS_ORGS: a list of organization names, separated by commas or spaces. */
export function parseOrganizations(value: string): string[] {
  const names = value.split(/[\s,]+/).filter(Boolean);
  if (names.length === 0) throw new Error("SAND_AZURE_DEVOPS_ORGS is empty");
  const seen = new Set<string>();
  for (const name of names) {
    if (!ORGANIZATION_PATTERN.test(name)) throw new Error(`SAND_AZURE_DEVOPS_ORGS: "${name}" is not an Azure DevOps organization name`);
    if (seen.has(name.toLowerCase())) throw new Error(`SAND_AZURE_DEVOPS_ORGS: "${name}" is in the list two times`);
    seen.add(name.toLowerCase());
  }
  return names;
}

interface TokenAnswer {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/** Entra refused a token request. `code` is the OAuth error, for example "interaction_required". */
export class EntraRefused extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** The claims of a JWT, with no check of the signature. Only for a token that came from Entra over TLS. */
function claims(token: string): Record<string, unknown> {
  try {
    const part = token.split(".")[1] ?? "";
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export class AzureDevOpsHost implements GitHost<AzureDevOpsLogin, { device: string }> {
  readonly name = "azure-devops";
  readonly host = "dev.azure.com";
  readonly upstream: string;
  readonly app?: GitAppCredential;
  readonly apps?: Readonly<Record<string, GitAppCredential>>;
  /** The organizations, by lower-case name, with the name as the settings give it. */
  private readonly organizations: Map<string, string>;
  private readonly tokenUrl: string;
  private readonly deviceUrl: string;
  private readonly send: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: AzureDevOpsOptions) {
    if (options.organizations.length === 0) throw new Error("Azure DevOps needs at least one organization");
    this.organizations = new Map(options.organizations.map((name) => [name.toLowerCase(), name]));
    const authority = `${(options.authority ?? "https://login.microsoftonline.com").replace(/\/+$/, "")}/${options.tenantId}/oauth2/v2.0`;
    this.tokenUrl = `${authority}/token`;
    this.deviceUrl = `${authority}/devicecode`;
    this.upstream = (options.upstream ?? "https://dev.azure.com").replace(/\/+$/, "");
    this.app = options.app;
    this.apps = { ...options.apps };
    this.send = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  private async post(url: string, form: Record<string, string>): Promise<TokenAnswer & Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.send(url, { method: "POST", body: new URLSearchParams(form), signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new Error(`no answer from Entra: ${error instanceof Error ? error.message : error}`);
    }
    const answer = (await response.json().catch(() => ({}))) as TokenAnswer & Record<string, unknown>;
    if (!response.ok && !answer.error) throw new Error(`Entra refused the token request: HTTP ${response.status}`);
    return answer;
  }

  private result(answer: TokenAnswer, via: AzureDevOpsLogin["via"]): LoginResult<AzureDevOpsLogin> {
    if (answer.error) throw new EntraRefused(answer.error, answer.error_description ?? answer.error);
    if (!answer.access_token || !answer.refresh_token || !answer.expires_in) {
      throw new Error("Entra gave no access token or no refresh token for Azure DevOps");
    }
    const expires = this.now().getTime() + answer.expires_in * 1000;
    return { login: { access: answer.access_token, refresh: answer.refresh_token, expires, via }, refreshAt: new Date(expires - REFRESH_AHEAD_MS) };
  }

  private async confidential(): Promise<Record<string, string>> {
    return { client_id: this.options.clientId, client_assertion_type: JWT_BEARER, client_assertion: await this.options.assertion() };
  }

  /**
   * The on-behalf-of grant with the Entra token of the caller. If Entra refuses it and the deployment has the
   * public client of the CLI, start the device code flow of that client instead.
   */
  async startLogin(context?: LoginContext): Promise<StartedLogin<AzureDevOpsLogin, { device: string }>> {
    let refused: string | null = null;
    if (context?.userToken) {
      const answer = await this.post(this.tokenUrl, {
        ...(await this.confidential()),
        grant_type: OBO_GRANT,
        requested_token_use: "on_behalf_of",
        assertion: context.userToken,
        scope: AZURE_DEVOPS_SCOPE,
      });
      if (!answer.error) return { result: this.result(answer, "obo") };
      refused = answer.error_description?.split(/\r?\n/)[0] ?? answer.error;
    } else {
      refused = "the request has no Entra token of a person";
    }
    if (!this.options.publicClientId) throw new Error(`Entra refused the login for Azure DevOps: ${refused}`);
    const answer = (await this.post(this.deviceUrl, { client_id: this.options.publicClientId, scope: AZURE_DEVOPS_SCOPE })) as TokenAnswer & {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      interval?: number;
    };
    if (!answer.device_code || !answer.user_code || !answer.verification_uri) {
      throw new Error(`Entra did not start the device code login: ${answer.error_description ?? answer.error ?? "no device code"}`);
    }
    const prompt: LoginPrompt = { url: answer.verification_uri, code: answer.user_code, needsInput: false, intervalSeconds: answer.interval ?? 5 };
    return { prompt, pending: { device: answer.device_code } };
  }

  async pollLogin(pending: { device: string }): Promise<LoginResult<AzureDevOpsLogin> | null> {
    const answer = await this.post(this.tokenUrl, { client_id: this.options.publicClientId ?? "", grant_type: DEVICE_GRANT, device_code: pending.device });
    if (answer.error === "authorization_pending" || answer.error === "slow_down") return null;
    return this.result(answer, "device");
  }

  async refresh(login: AzureDevOpsLogin): Promise<LoginResult<AzureDevOpsLogin>> {
    const client = login.via === "obo" ? await this.confidential() : { client_id: this.options.publicClientId ?? "" };
    if (!client.client_id) throw new LoginExpired("the deployment has no public client for this login now");
    const answer = await this.post(this.tokenUrl, { ...client, grant_type: "refresh_token", refresh_token: login.refresh, scope: AZURE_DEVOPS_SCOPE });
    // These errors need the person: an old or revoked refresh token, a new policy, or a revoked consent.
    if (answer.error === "invalid_grant" || answer.error === "interaction_required" || answer.error === "consent_required") {
      throw new LoginExpired(answer.error_description?.split(/\r?\n/)[0] ?? answer.error);
    }
    return this.result(answer, login.via);
  }

  /** ADO takes an Entra access token as a bearer token for Git over HTTPS. */
  authorization(login: AzureDevOpsLogin): string {
    return `Bearer ${login.access}`;
  }

  /** The name and the e-mail address of the person, from the claims of the access token. ADO links a commit by this address. */
  async account(login: AzureDevOpsLogin): Promise<GitAccount> {
    const found = claims(login.access);
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
    const email = [found.email, found.upn, found.unique_name, found.preferred_username].map(text).find((value) => value && /^[^\s<>@]+@[^\s<>@]+$/.test(value));
    if (!email) throw new Error("the Azure DevOps token has no e-mail address of the person");
    return { name: text(found.name) ?? email, email };
  }

  /**
   * The path at dev.azure.com for a repository path of the proxy, or null (404). The forms:
   * - `<org>/<project>/_git/<repo>` and `<org>/_git/<repo>`: as they are.
   * - `<org>/ssh/<project>/<repo>`: the SSH form (no `_git`), from the rewrite of `git@ssh.dev.azure.com:v3/<org>/`.
   * The organization must be in the list. A `.git` at the end is removed: ADO does not know it.
   */
  upstreamPath(repository: string): string | null {
    const parts = repository.split("/");
    const organization = this.organizations.get((parts[0] ?? "").toLowerCase());
    if (!organization) return null;
    const rest = parts.slice(1);
    let project: string | undefined;
    let repo: string | undefined;
    if (rest.length === 3 && rest[0] === "ssh") {
      [, project, repo] = rest;
    } else if (rest.length === 3 && rest[1] === "_git") {
      [project, , repo] = rest;
    } else if (rest.length === 2 && rest[0] === "_git") {
      repo = rest[1];
    } else {
      return null;
    }
    repo = repo?.replace(/\.git$/i, "");
    if (!repo || repo === "_git" || project === "_git") return null;
    return project ? `${organization}/${project}/_git/${repo}` : `${organization}/_git/${repo}`;
  }

  /**
   * The rewrites of the gitconfig in the sandbox, for each organization. `insteadOf` matches a prefix, thus the
   * forms with the organization before the path (`<org>@dev.azure.com`, `<org>.visualstudio.com`, the SSH forms)
   * need one entry for each organization.
   */
  rewrites(): GitRewrite[] {
    const out: GitRewrite[] = [];
    for (const organization of this.organizations.values()) {
      const lower = organization.toLowerCase();
      out.push(
        {
          path: `${this.host}/${organization}/`,
          insteadOf: [
            `https://dev.azure.com/${organization}/`,
            `https://${organization}@dev.azure.com/${organization}/`,
            `https://${lower}.visualstudio.com/`,
            `https://${lower}.visualstudio.com/DefaultCollection/`,
          ],
        },
        {
          path: `${this.host}/${organization}/ssh/`,
          insteadOf: [
            `git@ssh.dev.azure.com:v3/${organization}/`,
            `ssh://git@ssh.dev.azure.com/v3/${organization}/`,
            `${organization}@vs-ssh.visualstudio.com:v3/${organization}/`,
            `ssh://${organization}@vs-ssh.visualstudio.com/v3/${organization}/`,
          ],
        },
      );
    }
    return out;
  }
}

/** A source of Entra access tokens, as `ManagedIdentityCredential` of @azure/identity. */
export interface AccessTokenSource {
  getToken(scope: string, options?: { abortSignal?: AbortSignal }): Promise<{ token: string; expiresOnTimestamp: number } | null>;
}

/** Get a new token this long before the cached token ends. */
const IDENTITY_REFRESH_AHEAD_MS = 5 * 60 * 1000;

/**
 * The Git credential of agent identities for Azure DevOps: the Entra token of a user-assigned managed identity
 * of the control plane (see docs/azure-devops-design.md, section 6).
 *
 * An Entra agent identity cannot be a user of an Azure DevOps organization. Thus a managed identity is the
 * principal in Azure DevOps, and its access there is the outer limit. The Git policy of each agent identity
 * makes the limit smaller: the proxy checks the policy before it asks for a token. One token serves all
 * identities and repositories of the credential, because Azure DevOps gives a token no repository limit.
 */
export class ManagedIdentityGitCredential implements GitAppCredential {
  readonly kind = "managed-identity";
  private source: AccessTokenSource;
  private cached: { authorization: string; expires: number } | null = null;
  private pending: Promise<string> | null = null;
  private readonly now: () => Date;

  constructor(
    private readonly options: {
      /** The client ID of the managed identity, for the messages. */
      clientId: string;
      /** A new token source. The credential makes a new one after Azure DevOps refuses a token: the old one can hold the token in its memory. */
      source: () => AccessTokenSource;
      now?: () => Date;
    },
  ) {
    this.source = options.source();
    this.now = options.now ?? (() => new Date());
  }

  /** The policy check is the work of the caller. All identities and repositories of this credential get the same token. */
  async authorization(_identity: string, _repository: string, _policy: GitPolicy): Promise<string> {
    if (this.cached && this.cached.expires - IDENTITY_REFRESH_AHEAD_MS > this.now().getTime()) return this.cached.authorization;
    this.pending ??= this.fetch().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async fetch(): Promise<string> {
    let answer: { token: string; expiresOnTimestamp: number } | null;
    try {
      answer = await this.source.getToken(`${AZURE_DEVOPS_RESOURCE}/.default`, { abortSignal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new GitAppError(`no token of the managed identity ${this.options.clientId} for Azure DevOps: ${error instanceof Error ? error.message : error}`, 502);
    }
    if (!answer?.token) throw new GitAppError(`no token of the managed identity ${this.options.clientId} for Azure DevOps`, 502);
    const authorization = `Bearer ${answer.token}`;
    this.cached = { authorization, expires: answer.expiresOnTimestamp };
    return authorization;
  }

  async refused(authorization: string): Promise<void> {
    if (this.cached?.authorization !== authorization) return;
    this.cached = null;
    this.source = this.options.source();
  }
}
