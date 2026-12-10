import { FEED_NAME } from "../contract/feeds.ts";
import { isGitHubAppId, parseKeyVaultKeyId } from "./github-app.ts";

/**
 * Agent identities (see docs/agent-identity.md).
 *
 * An agent identity is a Microsoft Entra Agent ID. It has no credential. Its
 * blueprint holds the credential, and the control plane is the only holder of
 * it. A sandbox asks the control plane for an access token with its sandbox
 * token, in the format of a managed identity endpoint. Thus the Azure CLI and
 * the Azure SDKs in the sandbox work with no change, and the sandbox holds no
 * secret of Entra.
 *
 * No value of one tenant is in the code: all values come from the settings.
 */

export interface AgentIdentity {
  /** For example "agent-supplychain-dev". The engineer gives this name to "sand new --identity". */
  name: string;
  /** The name of the blueprint in the settings, for example "dev". */
  blueprint: string;
  /** The client ID of the agent identity. It is also its object ID. */
  clientId: string;
  /** The Entra object IDs of the engineers that can use the identity. "*": each engineer of the tenant. */
  users: string[];
  /** True: a sandbox on the computer of an engineer can use the identity. False: only a cloud sandbox of the control plane. */
  local: boolean;
  /**
   * The Git policy for each Git host, by DNS name (see docs/git.md). A sandbox with this identity
   * gets an installation token of the GitHub App for the host, not the login of the engineer.
   * Not there: the sandbox uses the login of the engineer, as a sandbox with no identity does.
   * The file has one policy object or a list of 1 to 10 policies for a host; this value always has the list.
   * A repository is in one policy of the list at most.
   */
  git?: Record<string, GitPolicy[]>;
  /**
   * The audiences that a sandbox with this identity can get a token for (docs/agent-identity.md, "Token audiences").
   * `allow` set: only those. `deny`: never. Not there: each audience but the API of sand (and the deployment's
   * SAND_TOKEN_AUDIENCE_DENY). The values stay as the file has them; `audienceKey` compares them.
   */
  tokenAudiences?: TokenAudiences;
  /**
   * The feeds of the catalog (SAND_FEEDS) that an agent sandbox with this identity can use with an `agent` or `shared`
   * credential (docs/package-feeds.md, section 5.2). Not there: none of them; public feeds still apply. The names are
   * checked against the catalog when the control plane starts.
   */
  feeds?: string[];
}

/** The token audience rule of an identity. Each value is a resource, with or without "/.default". */
export interface TokenAudiences {
  allow?: string[];
  deny?: string[];
}

/** The repositories that an identity can use on one Git host, and the access. */
export interface GitPolicy {
  /**
   * GitHub: "owner/name". Azure DevOps: "<organization>/<project>/<repository>". No ".git" at the end. The proxy
   * compares with no difference of upper case and lower case.
   */
  repositories: string[];
  /** "read": clone and fetch. "write": also push. */
  access: "read" | "write";
  /**
   * The name of a credential in "gitApps" of the settings: a GitHub App, or for Azure DevOps a managed identity.
   * Not there: the default credential of the host in the deployment.
   */
  app?: string;
}

/**
 * A named GitHub App (see docs/git.md, "More than one App"). Its installation list and its
 * permissions in GitHub are the outer limit of the identities that name it. No value is a secret.
 */
export interface GitHubAppSettings {
  /** The Git host of the App, for example "github.com". */
  host: string;
  /** The App ID, or the client ID of the App. */
  appId: string;
  /** The identifier of the private key of the App in Key Vault (see parseKeyVaultKeyId). */
  key: string;
}

/**
 * A named managed identity for Azure DevOps (see docs/azure-devops-design.md, section 6). Its access in the
 * Azure DevOps organization is the outer limit of the identities that name it. The control plane must have the
 * managed identity (the container app has it assigned). No value is a secret.
 */
export interface ManagedIdentityGitSettings {
  /** Always "dev.azure.com". */
  host: string;
  /** The client ID of the user-assigned managed identity. */
  managedIdentity: string;
}

/** A named Git credential of the settings ("gitApps"). */
export type GitAppSettings = GitHubAppSettings | ManagedIdentityGitSettings;

/** The Git host of Azure DevOps. Its repositories have three parts: organization, project and repository. */
export const AZURE_DEVOPS_HOST = "dev.azure.com";

/** The name that the audit record gives to the default App of the deployment. A named App cannot have it. */
export const DEFAULT_GIT_APP = "default";

const GIT_APP_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The largest number of repositories in one Git policy. */
export const MAX_POLICY_REPOSITORIES = 100;

const GIT_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** The rules of GitHub for the name of an account and of a repository. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPOSITORY_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** An Azure DevOps organization: letters, digits and hyphens. The same rule as ORGANIZATION_PATTERN in azure-devops.ts. */
const ADO_ORGANIZATION = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/;
/** An Azure DevOps project or repository name, as the Git proxy can carry it: no "%" escape other than a space. */
const ADO_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9._ -]{0,62}[A-Za-z0-9._-])?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * "<organization>/<project>/<repository>" for an Azure DevOps repository, or null. It reads the form of a policy
 * and the path forms of the proxy: "<org>/<project>/_git/<repo>" and "<org>/_git/<repo>" (the project has the
 * name of the repository). "%20" is a space. A ".git" at the end is removed.
 */
function azureDevOpsName(text: string): string | null {
  const parts = text.replace(/%20/g, " ").split("/");
  let organization: string | undefined;
  let project: string | undefined;
  let repository: string | undefined;
  if (parts.length === 3 && parts[1] === "_git") {
    [organization, , repository] = parts;
    project = repository?.replace(/\.git$/i, "");
  } else if (parts.length === 3) {
    [organization, project, repository] = parts;
  } else if (parts.length === 4 && parts[2] === "_git") {
    [organization, project, , repository] = parts;
  } else {
    return null;
  }
  repository = repository?.replace(/\.git$/i, "");
  if (!organization || !project || !repository || !ADO_ORGANIZATION.test(organization)) return null;
  for (const name of [project, repository]) {
    if (!ADO_NAME.test(name) || name === "_git" || /^\.+$/.test(name)) return null;
  }
  return `${organization}/${project}/${repository}`;
}

/**
 * The repository name of a policy for this Git host, with no ".git" at the end, or null if the text is not a
 * repository name. Azure DevOps ("dev.azure.com"): "<organization>/<project>/<repository>". Other hosts: "owner/name".
 */
export function repositoryName(text: string, host?: string): string | null {
  if (host === AZURE_DEVOPS_HOST) return azureDevOpsName(text);
  const parts = text.split("/");
  if (parts.length !== 2) return null;
  const owner = parts[0]!;
  const name = parts[1]!.replace(/\.git$/i, "");
  if (!OWNER.test(owner) || !REPOSITORY_NAME.test(name) || name === "." || name === "..") return null;
  return `${owner}/${name}`;
}

/** The repository of the policy that has this name ("owner/name" or "owner/name.git"), with no difference of case. Null: not in the policy. */
export function policyRepository(policy: GitPolicy, repository: string, host?: string): string | null {
  const name = repositoryName(repository, host)?.toLowerCase();
  return (name && policy.repositories.find((item) => item.toLowerCase() === name)) || null;
}

/** The largest number of policies of one identity for one Git host. */
export const MAX_HOST_POLICIES = 10;

/** The policy of the list that has this repository, with no difference of case. Undefined: no policy has it. */
export function findPolicy(policies: GitPolicy[], repository: string, host?: string): GitPolicy | undefined {
  return policies.find((policy) => policyRepository(policy, repository, host) !== null);
}

function parseGitPolicies(
  value: unknown,
  identity: string,
  apps: Record<string, GitAppSettings>,
  fail: (message: string) => never,
): Record<string, GitPolicy[]> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`"git" of "${identity}" must be an object with a Git host as each key`);
  const policies: Record<string, GitPolicy[]> = {};
  for (const [host, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!GIT_HOST.test(host)) fail(`"git" of "${identity}" has the Git host "${host}", which is not a DNS name in lower case`);
    const items: unknown[] = Array.isArray(entry) ? entry : [entry];
    if (items.length === 0 || items.length > MAX_HOST_POLICIES) {
      fail(`the Git policies of "${identity}" for ${host} must be one policy or a list of 1 to ${MAX_HOST_POLICIES} policies`);
    }
    const list: GitPolicy[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const policy = parseGitPolicy(item, host, identity, apps, fail);
      for (const name of policy.repositories) {
        if (seen.has(name.toLowerCase())) fail(`the Git policies of "${identity}" for ${host} have "${name}" in more than one policy`);
        seen.add(name.toLowerCase());
      }
      list.push(policy);
    }
    policies[host] = list;
  }
  return policies;
}

function parseGitPolicy(
  item: unknown,
  host: string,
  identity: string,
  apps: Record<string, GitAppSettings>,
  fail: (message: string) => never,
): GitPolicy {
  {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(`the Git policy of "${identity}" for ${host} must be an object`);
    const { repositories, access, app, ...other } = item as Record<string, unknown>;
    const unknown = Object.keys(other);
    if (unknown.length) fail(`the Git policy of "${identity}" for ${host} has the unknown key "${unknown[0]}"`);
    const form = host === AZURE_DEVOPS_HOST ? "organization/project/repository" : "owner/name";
    if (!Array.isArray(repositories) || repositories.length === 0 || repositories.length > MAX_POLICY_REPOSITORIES) {
      fail(`"repositories" of "${identity}" for ${host} must be a list of 1 to ${MAX_POLICY_REPOSITORIES} names "${form}"`);
    }
    const names: string[] = [];
    for (const repository of repositories as unknown[]) {
      const name = typeof repository === "string" ? repositoryName(repository, host) : null;
      if (!name) fail(`"${String(repository)}" in the Git policy of "${identity}" is not a repository name "${form}" (no wildcards)`);
      if (names.some((other) => other.toLowerCase() === name!.toLowerCase())) fail(`the Git policy of "${identity}" has "${name}" two times`);
      names.push(name!);
    }
    if (access !== undefined && access !== "read" && access !== "write") fail(`"access" of "${identity}" for ${host} must be "read" or "write"`);
    if (app !== undefined) {
      const named = typeof app === "string" && Object.hasOwn(apps, app) ? apps[app] : undefined;
      if (!named) fail(`"app" of "${identity}" for ${host} must be the name of a credential in "gitApps"`);
      if (named!.host !== host) fail(`"app" of "${identity}" for ${host} names the App "${app}" of the host ${named!.host}`);
    }
    return { repositories: names, access: access === "write" ? "write" : "read", ...(app !== undefined ? { app: app as string } : {}) };
  }
}

/**
 * The named Git credentials (the key "gitApps" of the settings). The format:
 * {"<name>": {"host": "github.com", "appId": "<App ID>", "key": "https://<vault>/keys/<name>/<version>"},
 *  "<name>": {"host": "dev.azure.com", "managedIdentity": "<client ID>"}}
 */
function parseGitApps(value: unknown, text: string, fail: (message: string) => never): Record<string, GitAppSettings> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) fail('"gitApps" must be an object with an App name as each key');
  const duplicate = duplicateKey(text, "gitApps");
  if (duplicate !== null) fail(`"gitApps" has the App "${duplicate}" two times`);
  const apps: Record<string, GitAppSettings> = {};
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    if (!GIT_APP_NAME.test(name)) fail(`the App name "${name}" must have only lower-case letters, digits and hyphens`);
    if (name === DEFAULT_GIT_APP) fail(`the App name "${DEFAULT_GIT_APP}" is for the default App of the deployment`);
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(`the App "${name}" must be an object`);
    const { host, appId, key, managedIdentity, ...other } = item as Record<string, unknown>;
    const unknown = Object.keys(other);
    if (unknown.length) fail(`the App "${name}" has the unknown key "${unknown[0]}"`);
    if (typeof host !== "string" || !GIT_HOST.test(host)) fail(`"host" of the App "${name}" must be a DNS name in lower case`);
    if (host === AZURE_DEVOPS_HOST || managedIdentity !== undefined) {
      // Azure DevOps takes the Entra token of a service principal: a managed identity of the control plane, no key.
      if (host !== AZURE_DEVOPS_HOST) fail(`"managedIdentity" of "${name}" is only for the host ${AZURE_DEVOPS_HOST}`);
      if (appId !== undefined || key !== undefined) fail(`"${name}" for ${AZURE_DEVOPS_HOST} has "managedIdentity" only, not "appId" or "key"`);
      if (typeof managedIdentity !== "string" || !UUID.test(managedIdentity)) fail(`"managedIdentity" of "${name}" must be the client ID (a GUID) of a managed identity`);
      apps[name] = { host: AZURE_DEVOPS_HOST, managedIdentity: (managedIdentity as string).toLowerCase() };
      continue;
    }
    if (typeof appId !== "string" || !isGitHubAppId(appId)) fail(`"appId" of the App "${name}" must be the number of the App or its client ID`);
    let keyId = "";
    try {
      keyId = parseKeyVaultKeyId(typeof key === "string" ? key : "");
    } catch (error) {
      fail(`"key" of the App "${name}": ${(error as Error).message}`);
    }
    apps[name] = { host: host as string, appId: appId as string, key: keyId };
  }
  return apps;
}

/**
 * The first key that is two times in the object at the top-level key `field` of the JSON text, or null.
 * JSON.parse keeps only the last value of a duplicate key, thus this function reads the text. The text must be valid JSON.
 */
function duplicateKey(text: string, field: string): string | null {
  interface Frame {
    object: boolean;
    keys: Set<string>;
    expectKey: boolean;
    checked: boolean;
  }
  const stack: Frame[] = [];
  /** The last key of the top-level object. */
  let topKey: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    const frame = stack.at(-1);
    if (char === '"') {
      let end = index + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const value = JSON.parse(text.slice(index, end + 1)) as string;
      index = end;
      if (frame?.object && frame.expectKey) {
        if (frame.checked && frame.keys.has(value)) return value;
        frame.keys.add(value);
        frame.expectKey = false;
        if (stack.length === 1) topKey = value;
      }
    } else if (char === "{" || char === "[") {
      const checked = char === "{" && stack.length === 1 && stack[0]!.object && topKey === field;
      stack.push({ object: char === "{", keys: new Set(), expectKey: char === "{", checked });
    } else if (char === "}" || char === "]") {
      stack.pop();
    } else if (char === "," && frame?.object) {
      frame.expectKey = true;
    }
  }
  return null;
}

export interface AgentSettings {
  /** The client ID of each blueprint, by its name. */
  blueprints: Record<string, string>;
  /** The named GitHub Apps, by name (see docs/git.md, "More than one App"). Empty: only the default App of the deployment. */
  gitApps?: Record<string, GitAppSettings>;
  identities: AgentIdentity[];
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Read the settings (the variable SAND_IDENTITIES). The format:
 * {"blueprints": {"dev": "<client ID>"},
 *  "gitApps": {"team-a": {"host": "github.com", "appId": "<App ID>", "key": "<Key Vault key identifier>"}},
 *  "identities": [{"name": "agent-x-dev", "blueprint": "dev", "clientId": "<client ID>", "users": ["*"], "local": true}]}
 */
export function parseAgentSettings(text: string): AgentSettings {
  const fail = (message: string): never => {
    throw new Error(`the identity settings are not valid: ${message}`);
  };
  let value: { blueprints?: unknown; identities?: unknown; gitApps?: unknown };
  try {
    value = JSON.parse(text);
  } catch {
    return fail("the text is not JSON");
  }
  const blueprints: Record<string, string> = {};
  for (const [name, clientId] of Object.entries((value?.blueprints ?? {}) as Record<string, unknown>)) {
    if (!NAME.test(name)) fail(`the blueprint name "${name}"`);
    if (typeof clientId !== "string" || !GUID.test(clientId)) fail(`the client ID of the blueprint "${name}"`);
    blueprints[name] = clientId as string;
  }
  const gitApps = parseGitApps(value?.gitApps, text, fail);
  const identities: AgentIdentity[] = [];
  for (const item of Array.isArray(value?.identities) ? (value.identities as Record<string, unknown>[]) : []) {
    const { name, blueprint, clientId, users, local, git, tokenAudiences, feeds } = item ?? {};
    if (typeof name !== "string" || !NAME.test(name)) fail(`the identity name "${String(name)}"`);
    if (identities.some((identity) => identity.name === name)) fail(`two identities have the name "${name}"`);
    if (typeof blueprint !== "string" || !(blueprint in blueprints)) fail(`"${name}" has an unknown blueprint`);
    if (typeof clientId !== "string" || !GUID.test(clientId)) fail(`the client ID of "${name}"`);
    if (!Array.isArray(users) || !users.every((user) => user === "*" || (typeof user === "string" && GUID.test(user)))) {
      fail(`"users" of "${name}" must be a list of object IDs, or ["*"]`);
    }
    if (local !== undefined && typeof local !== "boolean") fail(`"local" of "${name}" must be true or false`);
    const policies = parseGitPolicies(git, name as string, gitApps, fail);
    const audiences = parseTokenAudiences(tokenAudiences, name as string, fail);
    if (
      feeds !== undefined &&
      !(Array.isArray(feeds) && feeds.length <= 50 && feeds.every((feed) => typeof feed === "string" && FEED_NAME.test(feed)) && new Set(feeds).size === feeds.length)
    ) {
      fail(`"feeds" of "${name}" must be a list of at most 50 different feed names`);
    }
    identities.push({
      name: name as string,
      blueprint: blueprint as string,
      clientId: clientId as string,
      users: users as string[],
      local: local === true,
      ...(policies ? { git: policies } : {}),
      ...(audiences ? { tokenAudiences: audiences } : {}),
      ...(feeds !== undefined ? { feeds: [...(feeds as string[])] } : {}),
    });
  }
  return { blueprints, gitApps, identities };
}

/** At most this many audiences in one list. */
const MAX_AUDIENCES = 50;

/** `tokenAudiences` of an identity: `{ allow?: [...], deny?: [...] }`, each a non-empty list of resources. */
function parseTokenAudiences(value: unknown, name: string, fail: (message: string) => never): TokenAudiences | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`"tokenAudiences" of "${name}" must be { allow?: [...], deny?: [...] }`);
  const out: TokenAudiences = {};
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    if (key !== "allow" && key !== "deny") fail(`"tokenAudiences" of "${name}" has the unknown key "${key}"`);
    out[key as "allow" | "deny"] = parseAudienceList(list, `"tokenAudiences.${key}" of "${name}"`, fail);
  }
  return out;
}

/** A list of audiences: 1 to 50 resources (for example "api://<app ID>" or "https://graph.microsoft.com/.default"). */
export function parseAudienceList(value: unknown, label: string, fail: (message: string) => never): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AUDIENCES) fail(`${label} must be a list of 1 to ${MAX_AUDIENCES} audiences`);
  return (value as unknown[]).map((item) => {
    const text = typeof item === "string" ? item.trim() : "";
    if (!resourceScope(text)) fail(`${label} has an audience that is not a resource: ${JSON.stringify(item)}`);
    return text;
  });
}

/**
 * SAND_TOKEN_AUDIENCE_DENY: a JSON list of audiences that no sandbox gets a token for. Not set or empty text: none.
 * Not valid: the start stops.
 */
export function parseTokenAudienceDeny(text: string | undefined, label = "SAND_TOKEN_AUDIENCE_DENY"): string[] | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} must be a JSON list of audiences`);
  }
  return parseAudienceList(value, label, (message) => {
    throw new Error(message);
  });
}

const APP_ID_URI = /^api:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * The form of an audience for a comparison: lower case, no "/.default", no "/" at the end, and "api://<app ID>" as the
 * app ID. Entra gives the token of "api://<app ID>" with the app ID as `aud` (v2), thus the two forms are one audience.
 */
export function audienceKey(value: string): string {
  const text = value.trim().toLowerCase().replace(/\/\.default$/, "").replace(/\/+$/, "");
  return APP_ID_URI.exec(text)?.[1] ?? text;
}

/** Why an audience is refused for an identity. */
export type AudienceRefusal = "deployment_deny" | "identity_deny" | "not_allowed";

/**
 * The audience rule of the token path (docs/agent-identity.md, "Token audiences"), without the API of sand (the
 * service refuses it first). `deny` of the deployment, then `deny` of the identity, then `allow` of the identity.
 * `requested`: the resource of the request; `allow` applies to it only. Else the `aud` of a token: only the deny lists
 * apply to it (a resource that Entra maps to a denied app).
 */
export function audienceRefusal(
  identity: Pick<AgentIdentity, "tokenAudiences">,
  audience: string,
  deploymentDeny: ReadonlySet<string>,
  requested: boolean,
): AudienceRefusal | null {
  const key = audienceKey(audience);
  if (deploymentDeny.has(key)) return "deployment_deny";
  const rule = identity.tokenAudiences;
  if (rule?.deny?.some((item) => audienceKey(item) === key)) return "identity_deny";
  if (requested && rule?.allow && !rule.allow.some((item) => audienceKey(item) === key)) return "not_allowed";
  return null;
}

export interface AgentToken {
  accessToken: string;
  /** Seconds since 1970. */
  expiresOn: number;
}

/** Entra refused the token request. The message is safe to show to the sandbox. */
export class AgentTokenError extends Error {}

export interface AgentTokenSource {
  /** An access token of the agent identity for one resource, for example "https://management.azure.com". */
  token(identity: AgentIdentity, resource: string): Promise<AgentToken>;
}

const RESOURCE = /^[A-Za-z0-9][A-Za-z0-9:/._-]{0,199}$/;

/** The scope for a resource that a client gave, with or without "/" at its end. Null: the text is not a resource. */
export function resourceScope(resource: string): string | null {
  if (!RESOURCE.test(resource)) return null;
  return `${resource.replace(/\/+$/, "")}/.default`;
}

export interface EntraAgentOptions {
  tenantId: string;
  blueprints: Record<string, string>;
  /**
   * The credential of the blueprints: a token of the managed identity of the
   * control plane for "api://AzureADTokenExchange". Each blueprint has a
   * federated credential that trusts this managed identity. Thus there is no secret.
   */
  assertion: () => Promise<string>;
  /** For tests. Default: "https://login.microsoftonline.com". */
  authority?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

const EXCHANGE_SCOPE = "api://AzureADTokenExchange/.default";
const JWT_BEARER = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
/** Get a new token when the token in the memory has less than this time. */
const FRESH_SECONDS = 10 * 60;

/**
 * The token flow of an autonomous agent, in two requests:
 * 1. The blueprint gets a token for the agent identity ("fmi_path").
 * 2. The agent identity gets the access token for the resource with that token.
 */
export class EntraAgentTokens implements AgentTokenSource {
  private readonly url: string;
  private readonly send: typeof fetch;
  private readonly now: () => Date;
  private readonly cache = new Map<string, Promise<AgentToken>>();

  constructor(private readonly options: EntraAgentOptions) {
    const authority = (options.authority ?? "https://login.microsoftonline.com").replace(/\/+$/, "");
    this.url = `${authority}/${options.tenantId}/oauth2/v2.0/token`;
    this.send = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  token(identity: AgentIdentity, resource: string): Promise<AgentToken> {
    const scope = resourceScope(resource);
    if (!scope) return Promise.reject(new AgentTokenError(`"${resource}" is not a resource`));
    return this.cached(`${identity.clientId} ${scope}`, async () => {
      const exchange = await this.cached(`${identity.clientId} exchange`, async () => {
        const blueprint = this.options.blueprints[identity.blueprint];
        if (!blueprint) throw new AgentTokenError(`the settings have no blueprint "${identity.blueprint}"`);
        return this.request({
          client_id: blueprint,
          scope: EXCHANGE_SCOPE,
          fmi_path: identity.clientId,
          client_assertion_type: JWT_BEARER,
          client_assertion: await this.options.assertion(),
        });
      });
      return this.request({
        client_id: identity.clientId,
        scope,
        client_assertion_type: JWT_BEARER,
        client_assertion: exchange.accessToken,
      });
    });
  }

  /** One request at a time for each key, and no new request while the token is fresh. */
  private cached(key: string, make: () => Promise<AgentToken>): Promise<AgentToken> {
    // Each call waits for the call before it. Thus two calls at the same time make one request.
    const before: Promise<AgentToken | null> = this.cache.get(key)?.catch(() => null) ?? Promise.resolve(null);
    const next = before.then((held) =>
      held && held.expiresOn - this.now().getTime() / 1000 > FRESH_SECONDS ? held : make(),
    );
    this.cache.set(key, next);
    next.catch(() => {
      if (this.cache.get(key) === next) this.cache.delete(key);
    });
    return next;
  }

  private async request(form: Record<string, string>): Promise<AgentToken> {
    let response: Response;
    try {
      response = await this.send(this.url, {
        method: "POST",
        body: new URLSearchParams({ ...form, grant_type: "client_credentials" }),
      });
    } catch (error) {
      throw new AgentTokenError(`no answer from Entra: ${error instanceof Error ? error.message : error}`);
    }
    const answer = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!response.ok || !answer.access_token) {
      // The first line has the error code and the cause. The other lines are trace IDs.
      const cause = (answer.error_description ?? answer.error ?? `HTTP ${response.status}`).split("\n")[0]!.trim();
      throw new AgentTokenError(`Entra refused the token request: ${cause}`);
    }
    return {
      accessToken: answer.access_token,
      expiresOn: Math.floor(this.now().getTime() / 1000) + (answer.expires_in ?? 3600),
    };
  }
}
