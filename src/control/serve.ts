import { gatewayKeyVariable, parseGateways } from "../contract/gateway.ts";
import { parseMaxContextWindow } from "../contract/models.ts";
import { parseMcpCatalog } from "./gateways.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OmpGateway } from "./gateway.ts";
import { type GitHost, gitReadKey, GitHubHost } from "./git.ts";
import { policyWarnings } from "./git-list.ts";
import { parseGitRepositoriesText } from "@sand/repo-key/pattern";
import { AzureDevOpsHost, ManagedIdentityGitCredential, parseOrganizations } from "./azure-devops.ts";
import { GitHubApp, KEY_VAULT_SCOPE, KeyVaultSigner } from "./github-app.ts";
import { CloudFeedTokens, type FeedTokens } from "./feed-tokens.ts";
import { feedCredentialSources, parseFeedCatalog, unknownIdentityFeeds } from "./feeds.ts";
import { AZURE_DEVOPS_HOST, EntraAgentTokens, parseAgentSettings, parseTokenAudienceDeny, type GitHubAppSettings } from "./agents.ts";
import { checkAgentHosts, checkServices, EntraVerifier, parseAllowedUsers, parsePersonClients, parseServices, parseTextList, parseWebOrigins } from "./identity.ts";
import { LinkBridge } from "./link.ts";
import { IrohHostDialer } from "./computers.ts";
import { CachedRelayTokens, type RelayTokenSource } from "./relay.ts";
import { listen } from "./listen.ts";
import type { ProviderAdapter } from "./provider.ts";
import { OmpProvider } from "./providers/omp.ts";
import { AesSealer, type Sealer } from "./seal.ts";
import { parseNotifyHosts } from "./notify.ts";
import { BlobReleases, DirReleases } from "./release.ts";
import { BlobSessionFiles, DirSessionFiles } from "./session-files.ts";
import { ControlPlane, type ServiceOptions } from "./service.ts";
import { openDatabase, SqliteStore, type DatabaseSource, type Store } from "./store.ts";
import { dbSessionStore, openStores, type OpenedStores } from "./sessions/open.ts";
import { LibsqlDb, type LibsqlSettings } from "./db-libsql.ts";
import { openDbStore } from "./store-db.ts";
import type { SessionStore } from "./sessions/store.ts";
import { AzureBackend, DEFAULT_AZURE_IMAGE } from "../backends/azure.ts";
import { AZURE_RESOURCE } from "../backends/azure-api.ts";
import { BlobLock, LitestreamReplica } from "@sand/handoff/azure.ts";
import { Handoff } from "@sand/handoff/handoff.ts";
import { HandoffStoreOpener } from "./session-store-lifecycle.ts";
import { startStatusResponder, type Check } from "../vendor/platform-status.ts";
import { API_VERSION, REQUIRES, VERSION } from "../version.ts";
import { dockerHostSettings } from "./docker-host.ts";
import { AciRelayGroup, type RelayGroup } from "./relay-life.ts";

/** The longest time that a stop waits for model requests in progress. With the other steps it stays under the 30 s grace. */
const DRAIN_MS = 18_000;

/**
 * The entry point of the control plane service.
 *
 * All settings come from variables, thus the same image runs in each tenant:
 * - SAND_ENTRA_TENANT_ID, SAND_ENTRA_CLIENT_ID: the API app registration.
 * - SAND_ENTRA_SCOPE: the scope that a user token must have (default "sand.use").
 * - SAND_ALLOWED_USERS: required non-empty JSON array of admitted Entra object IDs.
 * - SAND_ADMIN_USERS: optional JSON array of administrator Entra object IDs; absent/empty disables administration.
 * - SAND_SERVICES: optional JSON allow list of service callers (docs/service-callers.md). Off when not set.
 * - SAND_GATEWAYS: optional JSON array of MCP gateways (docs/mcp.md). SAND_GATEWAY_KEY_<NAME>: the key of a
 *   `sharedKey` gateway. SAND_MCP_SERVERS: optional JSON object, the admin catalog of MCP servers.
 * - SAND_PERSON_CLIENTS: optional JSON array of the app IDs that may ask for a token of a person (the CLI, the web
 *   app, the Azure CLI). Set: a delegated token of any other app gets 403. SAND_CLI_CLIENT_ID and SAND_WEB_CLIENT_ID are in it.
 * - SAND_SERVICE_IMAGES: optional JSON array of the images a service may choose (default: only the default image).
 * - SAND_ENTRA_IDENTIFIER_URIS: optional JSON array of more identifier URIs of the API; /identity/token refuses them.
 * - SAND_TOKEN_AUDIENCE_DENY: optional JSON array of audiences that no sandbox gets a token for (docs/agent-identity.md).
 * - SAND_SERVICE_GRANT_DAYS: how long a grant of a person for an app-only service holds (default 90).
 * - SAND_SESSION_MAX_TIMEOUT_SECONDS, SAND_SESSION_MAX_TURNS: the largest `limits.timeoutSeconds` (default 86400, 60 to
 *   2592000) and `limits.maxTurns` (default 1000, 1 to 100000) of a session (docs/control-plane.md).
 * - SAND_SEAL_KEY: 32 bytes as base64. In Azure it comes from a Key Vault secret.
 * - SAND_DB: the path of the SQLite file (default: memory, for local tests only).
 * - SAND_DB_URL: the second store, a remote SQLite database over Hrana (sqliteless, platform ADR 0017), as
 *   "https://<host>/<db>/". The lease, the restore and Litestream run in the database service; this service starts no
 *   handoff. SAND_DB_TOKEN: the bearer token of that database (required, except for a server on this computer:
 *   localhost, 127.0.0.1 or ::1). SAND_DB_URL with SAND_DB, SAND_REPLICA_ACCOUNT, SAND_DB_ROLE or SAND_DB_ACCEPT_BEHIND:
 *   no start. SAND_DB_TOKEN with no SAND_DB_URL: no start. Not set: the SQLite file (the default).
 * - SAND_REPLICA_ACCOUNT: the storage account that holds the copy of the SQLite file. With it, the
 *   service uses the handoff library: Litestream sends the file to Blob Storage, and a blob lease
 *   selects the one writer. SAND_DB must be on a disk that only this copy of the service has.
 *   - SAND_REPLICA_CONTAINER (default "sqlite"), SAND_REPLICA_PATH (default "control").
 *   - LITESTREAM_REPLICA_URL: "abs://<account>@<container>/<path>", for the readers.
 *   - SAND_REPLICA_SYNC_INTERVAL: the time between two syncs (default "1s").
 *   - SAND_DB_ROLE: "reader" makes a copy that never writes (default "writer").
 *   - SAND_DB_ACCEPT_BEHIND: the operator escape for one start. A copy does not become the writer when the restored
 *     file is behind the handover record; the log gives the number. This variable with that number accepts the older
 *     copy one time (docs/control-plane.md, "The handover record"). Remove it after the start.
 *   - SAND_REPLICA_ENDPOINT and LITESTREAM_AZURE_ACCOUNT_KEY: for the Azurite emulator only.
 * - SAND_DB_HOST, SAND_DB_PORT, SAND_DB_USER, SAND_DB_PASSWORD, SAND_DB_NAME, SAND_DB_TLS: removed with the PostgreSQL store.
 *   The service refuses to start if one of them is set, so that a PostgreSQL deployment does not start on an empty SQLite file.
 * - SAND_PROVIDERS: the provider names, with commas (default "github-copilot,anthropic").
 * - SAND_GITHUB_CLIENT_ID: the client ID of the GitHub App for the Git proxy (see docs/git.md).
 *   Not set: the service has no Git proxy for GitHub.
 *   - SAND_GITHUB_CLIENT_SECRET: only if GitHub refuses a refresh without it.
 *   - SAND_GITHUB_HOST: the name of a GitHub Enterprise Server (default "github.com").
 *   - SAND_GITHUB_APP_ID and SAND_GITHUB_APP_KEY (preview): the App ID of the same GitHub App and the identifier
 *     of its private key in Key Vault ("https://<vault>/keys/<name>/<version>"). With them, an agent identity
 *     with a Git policy gets installation tokens (see docs/git.md). The key cannot be exported: Key Vault signs
 *     the App JWT, and the identity of the service needs the role "Key Vault Crypto User" on the key.
 *     SAND_GITHUB_API: the REST API (default "https://api.github.com", or "https://<host>/api/v3" with SAND_GITHUB_HOST).
 * - SAND_LINK_KEY: the secret key of the connection endpoint (iroh), as 64 hexadecimal characters.
 *   In Azure it comes from a Key Vault secret, thus the endpoint ID of the service does not change.
 *   SAND_LINK_KEY_FILE: a key file instead (the service makes the file if it does not exist).
 *   None of the two: the service opens no terminals, and the web app shows only the list.
 * - SAND_CLI_CLIENT_ID: the client ID of the public app registration that the `sand` CLI signs in with.
 *   With it, "GET /v1/setup" gives a new CLI its configuration. Default: SAND_WEB_CLIENT_ID.
 * - SAND_WEB_CLIENT_ID: the client ID of the app registration for the sign-in of the web app
 *   (see docs/web.md). Not set: the service has no web app.
 * - SAND_AZURE_SUBSCRIPTION, SAND_AZURE_RESOURCE_GROUP, SAND_AZURE_GROUP, SAND_AZURE_REGION: where the
 *   service makes cloud sandboxes (Azure Container Apps Sandboxes). The identity of the service needs the
 *   role "Container Apps SandboxGroup Data Owner" on the sandbox group. Not set: the service makes no sandboxes.
 *   - SAND_AZURE_IMAGE: the disk image of a new sandbox (default "sand-base").
 *   - The Docker host sandboxes (docs/docker-design.md, section 4): SAND_DOCKER_HOSTS=0 turns them off (default on).
 *     SAND_DOCKER_HOST_CPUS (default 2), SAND_DOCKER_HOST_MEMORY_MB (default 4096), SAND_DOCKER_HOST_DISK_GB
 *     (default 40): the size of one Docker host. SAND_DOCKER_HOST_IDLE_MINUTES (default 30): the time with no tunnel
 *     and no running container before the service stops it. SAND_DOCKER_HOST_IMAGE: its disk image (default:
 *     SAND_AZURE_IMAGE; recipe 17 or later); a sandbox made with an image of its own gets a Docker host on that
 *     image instead (dockerHostImage in docker-host.ts). SAND_DOCKER_TUNNEL (default "exec"): "relay" sends the tunnel clients
 *     through the relay at SAND_DOCKER_RELAY_URL (required then; docs/docker-design.md, "Slice 1 of the relay: built").
 *     With "relay" also required: SAND_DOCKER_RELAY_ADDRESSES (the private addresses of the relay, comma separated;
 *     the host of the URL is one of them) and SAND_DOCKER_RELAY_TOKEN (the shared token of the relay, from Key Vault;
 *     never logged). A sandbox with a live grant gets the relay rules with that token ("Slice 2 of the relay: built").
 *     SAND_DOCKER_RELAY_ID: the resource ID of the container group of the relay (slice 3, "Slice 3 of the relay:
 *     built"). With it, the service starts the relay at the first connect, uses its address of that run, and stops it
 *     when the last grant ends; the identity needs the role "Sand relay operator" on the group (infra/relay.bicep).
 *   - SAND_AZURE_VNET_CONNECTION: the VNet connection of the sandbox group. New sandboxes and Docker hosts are made in
 *     it (they reach the relay); a sandbox made before it uses the exec tunnel.
 * - SAND_IDENTITIES: the agent identities that sandboxes can use, as JSON (see docs/agent-identity.md).
 *   The identity of the service must be a federated credential of each blueprint. Not set: no sandbox
 *   gets an Azure identity. Its key "gitApps" (preview) holds more GitHub Apps for the Git proxy, each with its own
 *   Key Vault key (see docs/git.md, "More than one App"). The identity of the service needs "Key Vault Crypto User" on each key.
 * - SAND_FEEDS: the feed catalog of the deployment, JSON name to entry (docs/package-feeds.md, section 5.1). No secret.
 *   Not valid, or two feeds on the same host and path, or a name in `identities[].feeds` of SAND_IDENTITIES that it
 *   does not have: no start. Not set: no feeds. A feed with a `managedIdentity` source needs that managed identity on
 *   the container app; a `secret` source needs SAND_KEY_VAULT_URL (the Key Vault of the deployment, read with the
 *   identity of the service).
 * - SAND_GIT_REPOSITORIES: the repository list of the deployment, JSON { read, write, outside } (see
 *   docs/repository-approvals.md). The Git proxy refuses a repository outside it. Not set: no limit.
 * - SAND_RELEASE_ACCOUNT: the storage account that holds the `sand` programs for "sand update"
 *   (see docs/release.md). SAND_RELEASE_CONTAINER (default "releases").
 *   SAND_RELEASE_DIR: a folder on the disk instead.
 * - SAND_SESSION_FILES_ACCOUNT: the storage account that holds the files of the sessions outside the sandboxes
 *   (docs/session-state.md). SAND_SESSION_FILES_CONTAINER (default "sessions").
 *   SAND_SESSION_FILES_DIR: a folder on the disk instead. Neither: the bridge keeps no copy outside the sandbox.
 * - SAND_MIN_CLIENT: the oldest `sand` CLI that the service accepts (default: all).
 * - PORT (default 8080) and SAND_HOST: where the service listens. No SAND_HOST: all addresses.
 * - SAND_PUBLIC_URL: the address of this service as a sandbox sees it. Not set: the address of the request.
 * - SAND_AUTO_RETIRE_HOURS: the hours with no activity after which the service retires the compute of a cloud
 *   sandbox and keeps the work (docs/session-state.md, section 5). Default 48. 0: no automatic retirement.
 * - PORT: the listen port (default 8080).
 * - PLATFORM_STATUS_KEY and PLATFORM_DASHBOARD_IDS (optional): the status endpoint for the platform dashboard
 *   (platform ADR 0009, src/vendor/platform-status.ts). The key is a separate iroh key, not SAND_LINK_KEY. The
 *   dashboard dials it only while a person looks, so it does not wake a service that sleeps. Not set, or no
 *   package @number0/iroh: no status endpoint, and nothing else changes.
 */

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`set the variable ${name}`);
  return value;
}

/** SAND_DB_ACCEPT_BEHIND: the handover record to accept, a positive integer. A different value stops the start. */
export function acceptBehind(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const epoch = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(epoch) || epoch < 1) {
    throw new Error(`SAND_DB_ACCEPT_BEHIND must be the number of the handover record in the log, not "${value}"`);
  }
  console.warn(`control plane: SAND_DB_ACCEPT_BEHIND=${epoch}: a restored copy behind the handover record ${epoch} is accepted; remove the variable after this start`);
  return epoch;
}

interface Opened {
  store: Store;
  /** The session store, in the main database. Handoff replicas install it only after writer promotion. */
  sessions?: SessionStore;
  handoff?: Handoff<ReturnType<typeof openDatabase>>;
  openStores?: () => Promise<OpenedStores>;
}

/** The variables of the removed PostgreSQL store. A service with one of them set refuses to start. */
export const POSTGRES_VARIABLES = ["SAND_DB_HOST", "SAND_DB_PORT", "SAND_DB_USER", "SAND_DB_PASSWORD", "SAND_DB_NAME", "SAND_DB_TLS"];
export const POSTGRES_UNSUPPORTED = "PostgreSQL is no longer supported; Sand uses SQLite with Litestream.";

/** The variables of the file store that SAND_DB_URL replaces. One of them with SAND_DB_URL: no start. */
export const FILE_STORE_VARIABLES = ["SAND_DB", "SAND_REPLICA_ACCOUNT", "SAND_DB_ROLE", "SAND_DB_ACCEPT_BEHIND"];

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * SAND_DB_URL and SAND_DB_TOKEN: the remote store (db-libsql.ts), or null for the file store. A setting that mixes the
 * two stores, a URL that is not HTTP(S) or has credentials in it, or no token for a server on another computer stops
 * the start.
 */
export function remoteStoreSettings(env: Record<string, string | undefined>): LibsqlSettings | null {
  const url = env.SAND_DB_URL?.trim();
  const authToken = env.SAND_DB_TOKEN?.trim();
  if (!url) {
    if (authToken) throw new Error("SAND_DB_TOKEN is set with no SAND_DB_URL: set both for the remote store, or unset SAND_DB_TOKEN");
    return null;
  }
  const both = FILE_STORE_VARIABLES.filter((name) => env[name]);
  if (both.length > 0) throw new Error(`SAND_DB_URL replaces the SQLite file and its replica: unset ${both.join(", ")}, or unset SAND_DB_URL`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("SAND_DB_URL must be an HTTP(S) URL");
  }
  if (!(parsed.protocol === "https:" || parsed.protocol === "http:") || parsed.username || parsed.password) {
    throw new Error("SAND_DB_URL must be an HTTP(S) URL without credentials");
  }
  if (!authToken && !LOOPBACK.has(parsed.hostname)) throw new Error("SAND_DB_URL needs SAND_DB_TOKEN, the bearer token of the database");
  return { url, ...(authToken ? { authToken } : {}) };
}

async function openStore(): Promise<Opened> {
  const postgres = POSTGRES_VARIABLES.filter((name) => process.env[name]);
  if (postgres.length > 0) throw new Error(`${POSTGRES_UNSUPPORTED} Unset ${postgres.join(", ")}; there is no migration tool (the upgrade note "PostgreSQL store removed").`);
  const remote = remoteStoreSettings(process.env);
  if (remote) {
    // One Db for the control store and the session store: one write mutex. No handoff: sqliteless keeps the lease.
    const db = LibsqlDb.open(remote);
    const store = await openDbStore(db);
    const sessions = await dbSessionStore(db);
    console.log(`control plane: the store is the remote database ${new URL(remote.url).host} (SAND_DB_URL)`);
    return { store, sessions };
  }
  const account = process.env.SAND_REPLICA_ACCOUNT;
  if (!account) {
    const db = openDatabase(process.env.SAND_DB);
    const source: DatabaseSource = { read: () => db, write: async () => db, close: () => db.close() };
    const opened = await openStores(source);
    return { store: new SqliteStore(source), sessions: opened.sessions };
  }

  const options = {
    account,
    container: process.env.SAND_REPLICA_CONTAINER ?? "sqlite",
    path: process.env.SAND_REPLICA_PATH ?? "control",
    endpoint: process.env.SAND_REPLICA_ENDPOINT,
    syncInterval: process.env.SAND_REPLICA_SYNC_INTERVAL,
  };
  const handoff = new Handoff({
    lock: new BlobLock(options),
    replica: new LitestreamReplica(options),
    path: need("SAND_DB"),
    // Only the writer runs this, thus only one process makes or changes the tables.
    openWriter: openDatabase,
    mode: process.env.SAND_DB_ROLE === "reader" ? "reader" : "writer",
    acceptBehind: acceptBehind(process.env.SAND_DB_ACCEPT_BEHIND),
  });
  await handoff.start();
  const source: DatabaseSource = { read: () => handoff.read(), write: () => handoff.write() };
  return { store: new SqliteStore(source), handoff, openStores: () => openStores(source) };
}

/** Seconds between two runs of the refresh job. */
const REFRESH_INTERVAL_MS = 60 * 1000;
/** The interval of the check for idle cloud sandboxes (SAND_AUTO_RETIRE_HOURS). */
const AUTO_RETIRE_INTERVAL_MS = 15 * 60 * 1000;
/** The interval of the check for Docker hosts with no use (SAND_DOCKER_HOST_IDLE_MINUTES). */
const DOCKER_SWEEP_MS = 60 * 1000;
/** The time between two renewals of the egress tickets (each renews what ends within 2 hours). */
const EGRESS_RENEW_INTERVAL_MS = 60 * 1000;

/** SAND_NOTIFY_DELAY_SECONDS: the wait before a human-route notification. Not set: 120 seconds. */
function notifyDelaySeconds(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error("SAND_NOTIFY_DELAY_SECONDS must be a non-negative integer");
  return seconds;
}

const NOTIFY_SWEEP_MS = 15_000;

/** SAND_AUTO_RETIRE_HOURS: a number of hours, 0 or more. Not set: the default of the service. */
export function autoRetireHours(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours < 0) throw new Error(`SAND_AUTO_RETIRE_HOURS must be a number of hours, 0 or more (not "${value}")`);
  return hours;
}

/** The providers of the OMP library that the service accepts. More names can come from SAND_PROVIDERS. */
const DEFAULT_PROVIDERS = "github-copilot,anthropic";

export async function serve(
  providers: ProviderAdapter[] = (process.env.SAND_PROVIDERS ?? DEFAULT_PROVIDERS)
    .split(",")
    .map((name) => new OmpProvider(name.trim())),
) {
  const allowedUsers = parseAllowedUsers(process.env.SAND_ALLOWED_USERS);
  // Service callers (docs/service-callers.md): empty by default. A malformed value stops the start.
  const services = parseServices(process.env.SAND_SERVICES);
  const adminValue = process.env.SAND_ADMIN_USERS;
  let adminUsers: ReadonlySet<string> = new Set();
  if (adminValue !== undefined) {
    try {
      const ids: unknown = JSON.parse(adminValue);
      adminUsers = Array.isArray(ids) && ids.length === 0 ? new Set() : parseAllowedUsers(adminValue);
    } catch {
      throw new Error("SAND_ADMIN_USERS must be a JSON array of Entra object IDs");
    }
  }
  // The settings are read first: the control plane does not start if they are not valid, and they hold the named GitHub Apps.
  const settings = process.env.SAND_IDENTITIES ? parseAgentSettings(process.env.SAND_IDENTITIES) : undefined;
  // The repository list of the deployment (docs/repository-approvals.md). Not set: no limit. Not valid: no start.
  const gitRepositories = parseGitRepositoriesText(process.env.SAND_GIT_REPOSITORIES);
  // The feed catalog (docs/package-feeds.md). Not valid: no start.
  const feeds = parseFeedCatalog(process.env.SAND_FEEDS);
  const unknownFeedNames = unknownIdentityFeeds(feeds, settings?.identities ?? []);
  if (unknownFeedNames.length > 0) throw new Error(`SAND_IDENTITIES names feeds that SAND_FEEDS does not have: ${unknownFeedNames.join(", ")}`);
  // The managed identities and Key Vault secrets of the feeds (agent work, shared access). Only a cloud deployment.
  const feedSources = feedCredentialSources(feeds);
  let feedTokens: FeedTokens | undefined;
  if (feedSources.identities.length > 0 || feedSources.secrets.length > 0) {
    if (feedSources.secrets.length > 0 && !process.env.SAND_KEY_VAULT_URL) {
      throw new Error(`SAND_FEEDS names Key Vault secrets (${feedSources.secrets.join(", ")}), but SAND_KEY_VAULT_URL is not set`);
    }
    const { DefaultAzureCredential, ManagedIdentityCredential } = await import("@azure/identity");
    const credential = new DefaultAzureCredential();
    feedTokens = new CloudFeedTokens({
      identity: (clientId) => new ManagedIdentityCredential({ clientId }),
      vault: process.env.SAND_KEY_VAULT_URL || undefined,
      vaultToken: async () => (await credential.getToken(KEY_VAULT_SCOPE, { abortSignal: AbortSignal.timeout(30_000) })).token,
    });
  }
  for (const warning of policyWarnings(gitRepositories, settings?.identities ?? [], gitReadKey)) console.warn(warning);
  // The apps that may ask for a token of a person (docs/service-callers.md). Not set: all, as before.
  // Required when there are services.
  const personClients = parsePersonClients(process.env.SAND_PERSON_CLIENTS, [process.env.SAND_CLI_CLIENT_ID, process.env.SAND_WEB_CLIENT_ID], services.length > 0);
  const serviceImages = parseTextList("SAND_SERVICE_IMAGES", process.env.SAND_SERVICE_IMAGES);
  const apiIdentifierUris = parseTextList("SAND_ENTRA_IDENTIFIER_URIS", process.env.SAND_ENTRA_IDENTIFIER_URIS);
  const tokenAudienceDeny = parseTokenAudienceDeny(process.env.SAND_TOKEN_AUDIENCE_DENY);
  const webOrigins = parseWebOrigins(process.env.SAND_WEB_ORIGINS);
  // A service needs its own app registration: never the API of sand, a person client, or an agent identity.
  checkServices(services, {
    "the API of sand (SAND_ENTRA_CLIENT_ID)": process.env.SAND_ENTRA_CLIENT_ID,
    "the sand CLI (SAND_CLI_CLIENT_ID)": process.env.SAND_CLI_CLIENT_ID,
    "the sand web app (SAND_WEB_CLIENT_ID)": process.env.SAND_WEB_CLIENT_ID,
    ...Object.fromEntries(Object.entries(settings?.blueprints ?? {}).map(([name, id]) => [`the blueprint "${name}" (SAND_IDENTITIES)`, id])),
    ...Object.fromEntries((settings?.identities ?? []).map((identity) => [`the agent identity "${identity.name}" (SAND_IDENTITIES)`, identity.clientId])),
  }, personClients);
  // An agent host (docs/agent-host.md) names only identities of SAND_IDENTITIES, and each identity has one host.
  checkAgentHosts(services, settings?.identities.map((identity) => identity.name));
  const opened = await openStore();
  const { store, handoff } = opened;
  let sessions = opened.sessions;
  const grantDays = process.env.SAND_SERVICE_GRANT_DAYS ? Number(process.env.SAND_SERVICE_GRANT_DAYS) : undefined;
  if (grantDays !== undefined && !(Number.isInteger(grantDays) && grantDays >= 1 && grantDays <= 3650)) {
    throw new Error("SAND_SERVICE_GRANT_DAYS must be a whole number of days from 1 to 3650");
  }
  const sessionLimits = sessionLimitSettings(process.env);
  const gitHosts: GitHost[] = [];
  if (process.env.SAND_GITHUB_APP_ID && !process.env.SAND_GITHUB_CLIENT_ID) {
    throw new Error("SAND_GITHUB_APP_ID needs SAND_GITHUB_CLIENT_ID of the same GitHub App");
  }
  if (process.env.SAND_GITHUB_CLIENT_ID) {
    const githubHost = process.env.SAND_GITHUB_HOST || "github.com";
    const api = process.env.SAND_GITHUB_API || (githubHost !== "github.com" ? `https://${githubHost}/api/v3` : undefined);
    const named = Object.entries(settings?.gitApps ?? {}).filter((entry): entry is [string, GitHubAppSettings] => entry[1].host === githubHost && "appId" in entry[1]);
    let app: GitHubApp | undefined;
    const apps: Record<string, GitHubApp> = {};
    if (process.env.SAND_GITHUB_APP_ID || named.length) {
      // The identity of the service (a managed identity in Azure) signs with the keys in Key Vault. The service never holds a key.
      const { DefaultAzureCredential } = await import("@azure/identity");
      const credential = new DefaultAzureCredential();
      const token = async () => (await credential.getToken(KEY_VAULT_SCOPE, { abortSignal: AbortSignal.timeout(30_000) })).token;
      // Each App has its own signer, App JWT and tokens.
      if (process.env.SAND_GITHUB_APP_ID) {
        app = new GitHubApp({ appId: process.env.SAND_GITHUB_APP_ID, signer: new KeyVaultSigner({ keyId: need("SAND_GITHUB_APP_KEY"), token }), api });
      }
      for (const [name, item] of named) {
        apps[name] = new GitHubApp({ appId: item.appId, signer: new KeyVaultSigner({ keyId: item.key, token }), api });
      }
    }
    gitHosts.push(
      new GitHubHost({
        clientId: process.env.SAND_GITHUB_CLIENT_ID,
        clientSecret: process.env.SAND_GITHUB_CLIENT_SECRET || undefined,
        host: githubHost,
        app,
        apps,
      }),
    );
  }
  if (process.env.SAND_AZURE_DEVOPS_GIT_CLIENT_ID && !process.env.SAND_AZURE_DEVOPS_ORGS) {
    throw new Error("SAND_AZURE_DEVOPS_GIT_CLIENT_ID needs SAND_AZURE_DEVOPS_ORGS");
  }
  if (process.env.SAND_AZURE_DEVOPS_ORGS) {
    // Azure DevOps (docs/azure-devops-design.md): the login is an Entra token of the person, from the on-behalf-of flow
    // of the API of sand. The identity of the service is the credential of that app (a federated credential), thus no secret.
    const { DefaultAzureCredential, ManagedIdentityCredential } = await import("@azure/identity");
    const credential = new DefaultAzureCredential();
    // The agent identities with a Git policy for Azure DevOps use a managed identity of the service (section 6): an Entra
    // agent identity cannot be a user of an Azure DevOps organization. The container app must have each managed identity.
    const identityCredential = (clientId: string) =>
      new ManagedIdentityGitCredential({ clientId, source: () => new ManagedIdentityCredential({ clientId }) });
    const defaultClientId = process.env.SAND_AZURE_DEVOPS_GIT_CLIENT_ID;
    const apps: Record<string, ManagedIdentityGitCredential> = {};
    for (const [name, item] of Object.entries(settings?.gitApps ?? {})) {
      if ("managedIdentity" in item) apps[name] = identityCredential(item.managedIdentity);
    }
    gitHosts.push(
      new AzureDevOpsHost({
        tenantId: need("SAND_ENTRA_TENANT_ID"),
        clientId: need("SAND_ENTRA_CLIENT_ID"),
        assertion: async () => (await credential.getToken("api://AzureADTokenExchange/.default")).token,
        publicClientId: process.env.SAND_CLI_CLIENT_ID || undefined,
        organizations: parseOrganizations(process.env.SAND_AZURE_DEVOPS_ORGS),
        app: defaultClientId ? identityCredential(defaultClientId) : undefined,
        apps,
      }),
    );
  }
  for (const [name, item] of Object.entries(settings?.gitApps ?? {})) {
    if (!gitHosts.some((host) => host.host === item.host)) {
      console.warn(`the GitHub App "${name}" is for ${item.host}, but the service has no Git proxy for that host (SAND_GITHUB_CLIENT_ID, SAND_GITHUB_HOST)`);
    }
  }
  const link =
    process.env.SAND_LINK_KEY || process.env.SAND_LINK_KEY_FILE
      ? await LinkBridge.start({ key: process.env.SAND_LINK_KEY || undefined, keyFile: process.env.SAND_LINK_KEY_FILE })
      : undefined;
  // The host endpoint for the local agent on computers (docs/host-agent.md, section 4.2): its key comes from the link key.
  const hostDialer = link ? await startHostDialer(process.env.SAND_LINK_KEY, process.env.SAND_LINK_KEY_FILE) : undefined;
  const scope = process.env.SAND_ENTRA_SCOPE ?? "sand.use";
  let cloud: AzureBackend | undefined;
  let relayGroup: RelayGroup | undefined;
  if (process.env.SAND_AZURE_SUBSCRIPTION) {
    // The identity of the service (a managed identity in Azure), not the sign-in of an engineer.
    const { DefaultAzureCredential } = await import("@azure/identity");
    const credential = new DefaultAzureCredential();
    cloud = new AzureBackend({ token: async () => (await credential.getToken(`${AZURE_RESOURCE}/.default`)).token });
    if (process.env.SAND_DOCKER_RELAY_ID) {
      relayGroup = new AciRelayGroup({
        id: process.env.SAND_DOCKER_RELAY_ID,
        token: async () => (await credential.getToken("https://management.azure.com/.default")).token,
      });
    }
  }
  let agents: ServiceOptions["agents"];
  if (settings) {
    for (const identity of settings.identities) {
      for (const [name, policies] of Object.entries(identity.git ?? {})) {
        const host = gitHosts.find((item) => item.host === name);
        for (const policy of policies) {
          if (!(policy.app ? host?.apps?.[policy.app] : host?.app)) {
            // The proxy then refuses the Git requests of the identity to this host. It never uses the login of the engineer for it.
            if (name === AZURE_DEVOPS_HOST) {
              const app = policy.app ? `the managed identity "${policy.app}"` : "the default managed identity (SAND_AZURE_DEVOPS_GIT_CLIENT_ID)";
              console.warn(`the identity "${identity.name}" has a Git policy for ${name}, but the service has no ${app} for that host (SAND_AZURE_DEVOPS_ORGS)`);
              continue;
            }
            const app = policy.app ? `the GitHub App "${policy.app}"` : "the default GitHub App (SAND_GITHUB_APP_ID)";
            console.warn(`the identity "${identity.name}" has a Git policy for ${name}, but the service has no key for ${app} for that host`);
          }
        }
      }
    }
    // The identity of the service is the credential of the blueprints. Thus the service holds no secret of Entra.
    const { DefaultAzureCredential } = await import("@azure/identity");
    const credential = new DefaultAzureCredential();
    const tenantId = need("SAND_ENTRA_TENANT_ID");
    agents = {
      settings,
      tenantId,
      tokens: new EntraAgentTokens({
        tenantId,
        blueprints: settings.blueprints,
        assertion: async () => (await credential.getToken("api://AzureADTokenExchange/.default")).token,
      }),
    };
  }
  // The service relay (docs/service-callers.md, "Relay"): the identity of the service gets the token for the audience
  // of each relay. The tokens stay in memory until shortly before their end.
  let relayTokens: RelayTokenSource | undefined;
  // The MCP gateways (docs/mcp.md). A malformed value stops the start.
  const gateways = parseGateways(process.env.SAND_GATEWAYS);
  const gatewayKeys: Record<string, string> = {};
  for (const gateway of gateways) {
    const key = gateway.auth.kind === "sharedKey" ? process.env[gatewayKeyVariable(gateway.name)] : undefined;
    if (key) gatewayKeys[gateway.name] = key;
  }
  const mcpCatalog = parseMcpCatalog(
    process.env.SAND_MCP_SERVERS,
    gateways,
    services.filter((item) => item.relay?.mcp === true && !item.agentHost).map((item) => item.name),
  );
  if (services.some((item) => item.relay) || gateways.some((gateway) => gateway.auth.kind === "entra")) {
    const { DefaultAzureCredential } = await import("@azure/identity");
    const credential = new DefaultAzureCredential();
    relayTokens = new CachedRelayTokens(async (scope) => {
      const token = await credential.getToken(scope, { abortSignal: AbortSignal.timeout(30_000) });
      if (!token) throw new Error(`no token for the relay scope ${scope}`);
      return { token: token.token, expiresOnTimestamp: token.expiresOnTimestamp };
    });
  }
  const sealer: Sealer = await AesSealer.fromBase64(need("SAND_SEAL_KEY"));

  const service = new ControlPlane({
    store,
    allowedUsers,
    adminUsers,
    services,
    personClients,
    serviceGrantDays: grantDays,
    sessionLimits,
    apiClientId: process.env.SAND_ENTRA_CLIENT_ID,
    apiIdentifierUris,
    tokenAudienceDeny,
    serviceImages,
    webOrigins,
    sessions,
    cloud,
    agents,
    relayTokens,
    gateways,
    gatewayKeys,
    mcpCatalog,
    cloudImage: process.env.SAND_AZURE_IMAGE || DEFAULT_AZURE_IMAGE,
    dockerHosts: dockerHostSettings(process.env),
    ...(relayGroup ? { relayGroup, relayLife: { active: () => !handoff || handoff.role === "writer" } } : {}),
    vnetConnection: process.env.SAND_AZURE_VNET_CONNECTION || undefined,
    cloudLocation: process.env.SAND_AZURE_REGION,
    publicUrl: process.env.SAND_PUBLIC_URL || undefined,
    notifyTeamsUrl: process.env.SAND_NOTIFY_TEAMS_URL || undefined,
    notifyHosts: parseNotifyHosts(process.env.SAND_NOTIFY_HOSTS),
    notifyDelaySeconds: notifyDelaySeconds(process.env.SAND_NOTIFY_DELAY_SECONDS),
    autoRetireHours: autoRetireHours(process.env.SAND_AUTO_RETIRE_HOURS),
    minClient: process.env.SAND_MIN_CLIENT || undefined,
    releases: process.env.SAND_RELEASE_DIR
      ? new DirReleases(process.env.SAND_RELEASE_DIR)
      : process.env.SAND_RELEASE_ACCOUNT
        ? new BlobReleases({ account: process.env.SAND_RELEASE_ACCOUNT, container: process.env.SAND_RELEASE_CONTAINER ?? "releases" })
        : undefined,
    sessionFiles: process.env.SAND_SESSION_FILES_DIR
      ? new DirSessionFiles(process.env.SAND_SESSION_FILES_DIR)
      : process.env.SAND_SESSION_FILES_ACCOUNT
        ? new BlobSessionFiles({ account: process.env.SAND_SESSION_FILES_ACCOUNT, container: process.env.SAND_SESSION_FILES_CONTAINER ?? "sessions" })
        : undefined,
    linkEndpoint: link?.endpoint,
    link,
    hostDialer,
    webApp: webAppDir(),
    web: process.env.SAND_WEB_CLIENT_ID
      ? {
          tenantId: need("SAND_ENTRA_TENANT_ID"),
          clientId: process.env.SAND_WEB_CLIENT_ID,
          scope: `api://${need("SAND_ENTRA_CLIENT_ID")}/${scope}`,
        }
      : undefined,
    setup:
      process.env.SAND_CLI_CLIENT_ID || process.env.SAND_WEB_CLIENT_ID
        ? {
            tenantId: need("SAND_ENTRA_TENANT_ID"),
            clientId: need("SAND_ENTRA_CLIENT_ID"),
            cliClientId: (process.env.SAND_CLI_CLIENT_ID || process.env.SAND_WEB_CLIENT_ID)!,
            scope,
          }
        : undefined,
    status:
      handoff &&
      (() => {
        const sessionStoreReady = sessions !== undefined;
        return {
          ready: handoff.ready && (handoff.role !== "writer" || sessionStoreReady),
          role: handoff.role,
          epoch: handoff.epoch,
          sessionStoreReady,
        };
      }),
    verifier: new EntraVerifier({
      tenantId: need("SAND_ENTRA_TENANT_ID"),
      clientId: need("SAND_ENTRA_CLIENT_ID"),
      scope,
    }),
    sealer,
    providers,
    gitHosts,
    gitRepositories,
    feeds,
    feedTokens,
    gateway: new OmpGateway(),
    maxContextWindow: parseMaxContextWindow(process.env.SAND_MAX_CONTEXT_WINDOW),
    defaultModels: (process.env.SAND_DEFAULT_MODEL ?? "").split(",").map((entry) => entry.trim()).filter(Boolean),
  });

  const notifyTimer = setInterval(() => {
    if (handoff && handoff.role !== "writer") return;
    void service.sweepNotifications();
  }, NOTIFY_SWEEP_MS);
  notifyTimer.unref?.();
  if (!handoff || handoff.role === "writer") void service.sweepNotifications();

  const timer = setInterval(() => {
    const memory = process.memoryUsage();
    const MiB = 1024 * 1024;
    console.log(`control plane memory: rss=${(memory.rss / MiB).toFixed(1)} MB heapUsed=${(memory.heapUsed / MiB).toFixed(1)} MB`);
    // Only the writer can save a refreshed login.
    if (handoff && handoff.role !== "writer") return;
    service.refreshDue().catch((error) =>
      console.error(`refresh job: ${error instanceof Error && error.name === "AbortError" ? "upstream fetch was aborted" : error instanceof Error ? error.message : "unknown error"}`),
    );
  }, REFRESH_INTERVAL_MS);

  // Retire the compute of idle cloud sandboxes. Only the writer: the retirement changes the records.
  const retireTimer = setInterval(() => {
    if (handoff && handoff.role !== "writer") return;
    void service.retireIdle();
  }, AUTO_RETIRE_INTERVAL_MS);

  // Stop the Docker hosts with no use. Only the writer: a stop of a Docker host follows the records.
  const dockerTimer = setInterval(() => {
    if (handoff && handoff.role !== "writer") return;
    void service.sweepDockerHosts();
  }, DOCKER_SWEEP_MS);
  // Renew the egress tickets in the rules of the running sandboxes and Docker hosts before they end
  // (src/control/egress-ticket.ts). Only the writer: a renewal changes the records.
  const renewTimer = setInterval(() => {
    if (handoff && handoff.role !== "writer") return;
    void service.renewEgressTickets().catch((error: unknown) =>
      console.error(`egress tickets: the renewal failed: ${error instanceof Error ? error.message : "unknown error"}`),
    );
  }, EGRESS_RENEW_INTERVAL_MS);
  // The real state of the relay at the start (a relay left running by the copy before this one stops).
  if (!handoff || handoff.role === "writer") void service.relayLife?.sweep();

  const openDeferredStores = opened.openStores;
  const storeOpener = handoff && openDeferredStores
    ? new HandoffStoreOpener(handoff, openDeferredStores, (stores) => {
        sessions = stores.sessions;
        service.installStores(sessions);
      })
    : undefined;
  storeOpener?.start();

  const server = listen(service, link, Number(process.env.PORT ?? 8080), process.env.SAND_HOST || undefined);
  console.log(`sand control plane listens on port ${server.port}`);
  if (link) console.log(`the connection endpoint of the service is ${link.endpoint}`);
  if (hostDialer) console.log(`the host endpoint of the service (computers) is ${hostDialer.endpoint}`);
  // The platform dashboard (optional; it never throws, and the service does not wait for it). The checks use only
  // what the service knows: they call no other product.
  const platformStatus = startStatusResponder({
    product: "sand",
    version: VERSION,
    api: API_VERSION,
    requires: REQUIRES,
    checks: (): Check[] => {
      if (!handoff) return [{ name: "store", state: "ok" }];
      const ready = handoff.ready && (handoff.role !== "writer" || sessions !== undefined);
      return [{ name: "store", state: ready ? "ok" : "warn", detail: `${handoff.role}, epoch ${handoff.epoch}` }];
    },
  });
  return {
    server,
    async stop() {
      clearInterval(timer);
      clearInterval(retireTimer);
      clearInterval(dockerTimer);
      clearInterval(notifyTimer);
      clearInterval(renewTimer);
      service.dockerHosts?.close();
      service.sessions?.stopRecovery();
      await storeOpener?.stop();
      // The sequence of a handoff: refuse writes, do the last sync, release the lease.
      // Reads continue until the requests in progress are complete.
      await handoff?.release();
      // Take no new connections. The databases stay open for reads, so the model requests in progress
      // (an agent turn waits on them) can complete. The platform gives 30 s after SIGTERM.
      const graceful = server.stop();
      const until = Date.now() + DRAIN_MS;
      while (service.activeGatewayRequests > 0 && Date.now() < until) await Bun.sleep(200);
      if (service.activeGatewayRequests > 0) console.warn(`the stop closes ${service.activeGatewayRequests} model requests`);
      // An open terminal of the web app must not hold the stop: wait a short time, then close all connections.
      await Promise.race([graceful, Bun.sleep(3000)]);
      void server.stop(true);
      await link?.stop();
      await hostDialer?.close();
      await platformStatus.close();
      await handoff?.close();
      await sessions?.db.close();
      await store.close?.();
    },
  };
}

/**
 * Bind the host endpoint (docs/host-agent.md, section 4.2). A failure is not fatal: the service then has no computers,
 * and the terminals work as before.
 */
async function startHostDialer(key: string | undefined, keyFile: string | undefined): Promise<IrohHostDialer | undefined> {
  try {
    const hex = key || (keyFile ? readFileSync(keyFile, "utf8").trim() : "");
    return await IrohHostDialer.start(hex);
  } catch (error) {
    console.warn(`the host endpoint did not start, thus there are no computers: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

if (import.meta.main) {
  process.on("unhandledRejection", (error: unknown) => {
    if (error instanceof Error && error.name === "AbortError") {
      console.warn("control plane: an upstream fetch was aborted during startup or handoff");
      return;
    }
    throw error;
  });
  const running = await serve();
  // The platform sends SIGTERM before it stops the container. The store must write its data first.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      running.stop().finally(() => process.exit(0));
    });
  }
}

/** The folder of the built web app: SAND_WEB_APP_DIR, else apps/sand-web/dist of the repository when it has a build. */
function webAppDir(): string | undefined {
  if (process.env.SAND_WEB_APP_DIR) return process.env.SAND_WEB_APP_DIR;
  const dir = join(import.meta.dir, "..", "..", "apps", "sand-web", "dist");
  return existsSync(join(dir, "index.html")) ? dir : undefined;
}

/**
 * S5: the largest limits of a session (SAND_SESSION_MAX_TIMEOUT_SECONDS: 60 to 2592000 seconds, default 86400;
 * SAND_SESSION_MAX_TURNS: 1 to 100000, default 1000). A bad value stops the start.
 */
export function sessionLimitSettings(env: Record<string, string | undefined>): { maxTimeoutSeconds?: number; maxTurns?: number } {
  const read = (name: string, min: number, max: number): number | undefined => {
    const text = env[name]?.trim();
    if (!text) return undefined;
    const value = Number(text);
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    }
    return value;
  };
  const maxTimeoutSeconds = read("SAND_SESSION_MAX_TIMEOUT_SECONDS", 60, 30 * 24 * 60 * 60);
  const maxTurns = read("SAND_SESSION_MAX_TURNS", 1, 100_000);
  return { ...(maxTimeoutSeconds === undefined ? {} : { maxTimeoutSeconds }), ...(maxTurns === undefined ? {} : { maxTurns }) };
}
