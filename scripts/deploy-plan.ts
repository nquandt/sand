/**
 * `bun scripts/deploy-control.ts --config <profile> --plan`: what a deploy would set on the service app (the Container
 * App `<prefix>-control`), compared with the live app, and no change at all.
 *
 * The plan reads and checks the inputs as the deploy does (scripts/deploy-inputs.ts), builds the same template
 * parameters (controlParameters), and computes the app as infra/control.bicep would make it (plannedControlApp): the
 * environment variables (values and secret references), the secrets, the image, the resources, the scale, the ingress,
 * the identities, the disk and the probes. It reads the live app with `az containerapp show` and prints one line for
 * each setting: same, changed (old -> new), added or removed. A secret value is never printed.
 *
 * Read only, by construction: this module imports no function of the deploy that writes (scripts/deploy-control.ts,
 * scripts/images.ts), and every Azure CLI call goes through `readOnlyAz`, which refuses a command that is not a read
 * (test/deploy-plan.test.ts runs a plan with a fake Azure CLI and checks each command).
 */
import { AZURE_DEVOPS_RESOURCE } from "../src/control/azure-devops.ts";
import { parseFeedCatalog } from "../src/control/feeds.ts";
import { addFeedIdPaths, type AzureFeedIds, feedIdGapMessages, platformStatusParameters } from "./deployment-config.ts";
import { baseParameters, controlParameters, type DeployInputs, type TemplateParameters } from "./deploy-inputs.ts";

/** An Azure CLI runner: the arguments after `az`; with allowFailure a failed command gives "" (as az() of the deploy). */
export type AzRun = (args: string[], options?: { allowFailure?: boolean }) => Promise<string>;

/** Where the plan prints. */
export type PlanOut = { log: (text: string) => void; warn: (text: string) => void };

/** The last words of an az command that only read. */
const READ_VERBS = new Set(["show", "list", "exists", "get-access-token"]);

/**
 * True when the az command only reads: its command words (before the first option) end with a read verb (show, list,
 * exists, get-access-token), or it is `az rest --method GET`. Everything else (create, set, update, delete, upload,
 * assign, login, a PATCH or a POST) is a write.
 */
export function isReadCommand(args: string[]): boolean {
  const firstOption = args.findIndex((arg) => arg.startsWith("-"));
  const words = firstOption < 0 ? args : args.slice(0, firstOption);
  if (words[0] === "rest") {
    const method = args.indexOf("--method");
    return words.length === 1 && method >= 0 && args[method + 1]?.toUpperCase() === "GET";
  }
  return words.length >= 2 && READ_VERBS.has(words[words.length - 1]!);
}

/** The runner of the plan: `run` for a read command; any other command throws before it runs. */
export function readOnlyAz(run: AzRun): AzRun {
  return async (args, options) => {
    if (!isReadCommand(args)) throw new Error(`--plan refused "az ${args.slice(0, 4).join(" ")}": a plan runs only read commands`);
    return run(args, options);
  };
}

/** An environment variable of the app: a value or a reference to a secret of the app. */
export type EnvItem = { value: string } | { secretRef: string };
/** A secret of the app: a Key Vault reference (read with the identity) or a value. */
export type SecretItem = { keyVaultUrl: string; identity: string } | { value?: string };

/** The settings of the service app that a deploy sets (infra/control.bicep, resource app). */
export type AppShape = {
  image: unknown;
  cpu: unknown;
  memory: unknown;
  minReplicas: unknown;
  maxReplicas: unknown;
  scaleRules: unknown;
  ingress: { external?: unknown; targetPort?: unknown; transport?: unknown; allowInsecure?: unknown };
  activeRevisionsMode: unknown;
  environmentId: unknown;
  identityType: unknown;
  identities: string[];
  secrets: Record<string, SecretItem>;
  env: Record<string, EnvItem>;
  volumeMounts: unknown;
  volumes: unknown;
  probes: unknown;
  terminationGracePeriodSeconds: unknown;
};

/** A value that the deploy makes and the plan cannot read (a resource that is not there yet). */
export const MADE_BY_DEPLOY = "(made by the deploy)";

/** The values of Azure that the template uses for the app: from the base resources, read by the plan. */
export type AppContext = {
  subscriptionId: string;
  resourceGroup: string;
  /** The region of the resource group (the default of `location`). */
  resourceGroupLocation: string;
  vaultUri: string;
  storageName: string;
  identityId: string;
  identityClientId: string;
  environmentId: string;
  environmentDomain: string;
  adoGitIdentity?: { id: string; clientId: string };
  feedsIdentityId?: string;
};

/**
 * The addresses of the relay (infra/relay.bicep): the first /29 of the second /24 of the address space; Azure keeps
 * the first 4 addresses of a subnet, thus .4, .5 and .6.
 */
export function relayAddresses(addressSpace: string): string[] {
  const address = addressSpace.split("/")[0]!;
  const start = address.split(".").map(Number).reduce((sum, octet) => sum * 256 + octet, 0) + 256;
  const text = (value: number) => [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
  return [4, 5, 6].map((offset) => text(start + offset));
}

/**
 * The service app as infra/control.bicep makes it from `params` (the parameters of controlParameters) and `azure` (the
 * values of the base resources). A change of the app in control.bicep needs the same change here:
 * test/deploy-plan.test.ts compares the names of the variables and secrets of both.
 */
export function plannedControlApp(params: TemplateParameters, azure: AppContext): AppShape {
  const text = (name: string, fallback = "") => (params[name] === undefined ? fallback : String(params[name]));
  const flag = (name: string) => params[name] === true;
  const list = (name: string) => (Array.isArray(params[name]) ? (params[name] as unknown[]) : []);
  const prefix = text("prefix", "sand");
  const location = text("location", azure.resourceGroupLocation);
  const sandboxGroupName = text("sandboxGroupName");
  const sandboxResourceGroup = text("sandboxResourceGroup", azure.resourceGroup);
  const remoteStore = text("storeUrl") !== "";
  const platformStatus = text("platformStatusKey") !== "" && text("platformDashboardIds") !== "";
  const useRelay = flag("deployApp") && flag("dockerRelay") && sandboxGroupName !== "";
  const terminals = flag("terminals");
  const notifyTeams = flag("notifyTeams");
  const gatewayKeys = list("gatewayKeys") as { name: string; env: string }[];
  const keyVault = (name: string): SecretItem => ({ keyVaultUrl: `${azure.vaultUri}secrets/${name}`, identity: azure.identityId });

  const secrets: Record<string, SecretItem> = { "seal-key": keyVault("seal-key") };
  if (terminals) secrets["link-key"] = keyVault("link-key");
  if (platformStatus) secrets["platform-status-key"] = { value: text("platformStatusKey") };
  if (useRelay) secrets["relay-token"] = keyVault("relay-token");
  if (notifyTeams) secrets["notify-teams-url"] = keyVault("notify-teams-url");
  if (remoteStore) secrets["sand-db-token"] = { value: text("storeToken") };
  for (const key of gatewayKeys) secrets[key.name] = keyVault(key.name);

  const env: Record<string, EnvItem> = {};
  const set = (name: string, value: string) => (env[name] = { value });
  const ref = (name: string, secretRef: string) => (env[name] = { secretRef });
  set("SAND_ENTRA_TENANT_ID", text("entraTenantId"));
  set("SAND_ENTRA_CLIENT_ID", text("entraClientId"));
  set("SAND_ENTRA_SCOPE", text("entraScope", "sand.use"));
  set("SAND_ALLOWED_USERS", text("allowedUsers"));
  set("SAND_ADMIN_USERS", text("adminUsers", "[]"));
  set("SAND_GITHUB_CLIENT_ID", text("githubClientId"));
  set("SAND_AZURE_DEVOPS_ORGS", text("azureDevOpsOrgs"));
  ref("SAND_SEAL_KEY", "seal-key");
  set("SAND_WEB_CLIENT_ID", text("webClientId"));
  set("SAND_CLI_CLIENT_ID", text("cliClientId"));
  set("SAND_PUBLIC_URL", azure.environmentDomain === MADE_BY_DEPLOY ? MADE_BY_DEPLOY : `https://${prefix}-control.${azure.environmentDomain}`);
  set("AZURE_CLIENT_ID", azure.identityClientId);
  if (terminals) ref("SAND_LINK_KEY", "link-key");
  if (platformStatus) {
    ref("PLATFORM_STATUS_KEY", "platform-status-key");
    set("PLATFORM_DASHBOARD_IDS", text("platformDashboardIds"));
  }
  if (text("identities")) set("SAND_IDENTITIES", text("identities"));
  if (text("gitRepositories")) set("SAND_GIT_REPOSITORIES", text("gitRepositories"));
  if (text("feeds")) {
    set("SAND_FEEDS", text("feeds"));
    set("SAND_KEY_VAULT_URL", azure.vaultUri);
  }
  if (text("serviceCallers")) set("SAND_SERVICES", text("serviceCallers"));
  if (text("gateways")) set("SAND_GATEWAYS", text("gateways"));
  if (notifyTeams) ref("SAND_NOTIFY_TEAMS_URL", "notify-teams-url");
  if (text("mcpServers")) set("SAND_MCP_SERVERS", text("mcpServers"));
  for (const key of gatewayKeys) ref(key.env, key.name);
  if (text("personClients")) set("SAND_PERSON_CLIENTS", text("personClients"));
  if (text("webOrigins")) set("SAND_WEB_ORIGINS", text("webOrigins"));
  if (text("tokenAudienceDeny")) set("SAND_TOKEN_AUDIENCE_DENY", text("tokenAudienceDeny"));
  if (flag("azureDevOpsGitIdentity")) set("SAND_AZURE_DEVOPS_GIT_CLIENT_ID", azure.adoGitIdentity?.clientId ?? MADE_BY_DEPLOY);
  if (text("githubAppId")) {
    set("SAND_GITHUB_APP_ID", text("githubAppId"));
    set("SAND_GITHUB_APP_KEY", text("githubAppKey"));
  }
  if (sandboxGroupName) {
    set("SAND_AZURE_SUBSCRIPTION", azure.subscriptionId);
    set("SAND_AZURE_RESOURCE_GROUP", sandboxResourceGroup);
    set("SAND_AZURE_GROUP", sandboxGroupName);
    set("SAND_AZURE_REGION", text("sandboxRegion", location));
    set("SAND_AZURE_IMAGE", text("sandboxImage", "sand-base"));
  }
  if (useRelay) {
    const addresses = relayAddresses(text("relayAddressSpace", "10.61.0.0/16"));
    set("SAND_DOCKER_TUNNEL", "relay");
    set("SAND_DOCKER_RELAY_URL", `http://${addresses[0]}`);
    set("SAND_DOCKER_RELAY_ADDRESSES", addresses.join(","));
    ref("SAND_DOCKER_RELAY_TOKEN", "relay-token");
    set("SAND_DOCKER_RELAY_ID", `/subscriptions/${azure.subscriptionId}/resourceGroups/${azure.resourceGroup}/providers/Microsoft.ContainerInstance/containerGroups/${prefix}-relay`);
    set("SAND_AZURE_VNET_CONNECTION", text("relayVnetConnection", `${prefix}-relay`));
  }
  if (text("buildkitImage")) set("SAND_DOCKER_BUILDKIT_IMAGE", text("buildkitImage"));
  if (remoteStore) {
    set("SAND_DB_URL", text("storeUrl"));
    ref("SAND_DB_TOKEN", "sand-db-token");
    set("SAND_RELEASE_ACCOUNT", azure.storageName);
    set("SAND_RELEASE_CONTAINER", "releases");
    set("SAND_SESSION_FILES_ACCOUNT", azure.storageName);
    set("SAND_SESSION_FILES_CONTAINER", "sessions");
  } else {
    set("SAND_DB", "/data/control.db");
    set("SAND_REPLICA_ACCOUNT", azure.storageName);
    set("SAND_RELEASE_ACCOUNT", azure.storageName);
    set("SAND_RELEASE_CONTAINER", "releases");
    set("SAND_REPLICA_CONTAINER", "sqlite");
    set("SAND_REPLICA_PATH", "control");
    set("SAND_SESSION_FILES_ACCOUNT", azure.storageName);
    set("SAND_SESSION_FILES_CONTAINER", "sessions");
    set("SAND_REPLICA_SYNC_INTERVAL", text("syncInterval", "1s"));
    set("LITESTREAM_REPLICA_URL", `abs://${azure.storageName}@sqlite/control`);
  }

  const identities = [
    azure.identityId,
    ...(flag("azureDevOpsGitIdentity") ? [azure.adoGitIdentity?.id ?? `${MADE_BY_DEPLOY} ${prefix}-ado-git-id`] : []),
    ...(list("gitIdentityIds") as string[]),
    ...(flag("feedsIdentity") ? [azure.feedsIdentityId ?? `${MADE_BY_DEPLOY} ${prefix}-feeds-id`] : []),
    ...(list("feedIdentityIds") as string[]),
  ];
  return {
    image: text("image"),
    cpu: Number(text("cpu", "0.5")),
    memory: text("memory", "1Gi"),
    minReplicas: Number(text("minReplicas", "0")),
    maxReplicas: 1,
    scaleRules: [{ name: "http", http: { metadata: { concurrentRequests: "50" } } }],
    ingress: { external: true, targetPort: 8080, transport: "auto", allowInsecure: false },
    activeRevisionsMode: "Single",
    environmentId: azure.environmentId,
    identityType: "UserAssigned",
    identities: [...new Set(identities)],
    secrets,
    env,
    volumeMounts: remoteStore ? [] : [{ volumeName: "data", mountPath: "/data" }],
    volumes: remoteStore ? [] : [{ name: "data", storageType: "EmptyDir" }],
    probes: [
      { type: "Startup", httpGet: { path: "/healthz", port: 8080 }, periodSeconds: 3, failureThreshold: 40 },
      { type: "Liveness", httpGet: { path: "/healthz", port: 8080 }, periodSeconds: 30 },
      { type: "Readiness", httpGet: { path: "/ready", port: 8080 }, periodSeconds: 5 },
    ],
    terminationGracePeriodSeconds: 30,
  };
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});

/** The settings of the live app from the JSON of `az containerapp show`; null when there is no app. */
export function liveControlApp(shown: string): AppShape | null {
  if (!shown.trim()) return null;
  const app = object(JSON.parse(shown));
  if (Object.keys(app).length === 0) return null;
  const properties = object(app.properties);
  const configuration = object(properties.configuration);
  const template = object(properties.template);
  const containers = Array.isArray(template.containers) ? (template.containers as Json[]) : [];
  const container = object(containers.find((item) => object(item).name === "control") ?? containers[0]);
  const resources = object(container.resources);
  const scale = object(template.scale);
  const ingress = object(configuration.ingress);
  const identity = object(app.identity);
  const secrets: Record<string, SecretItem> = {};
  for (const item of Array.isArray(configuration.secrets) ? (configuration.secrets as Json[]) : []) {
    const secret = object(item);
    const name = String(secret.name ?? "");
    secrets[name] = typeof secret.keyVaultUrl === "string" && secret.keyVaultUrl
      ? { keyVaultUrl: secret.keyVaultUrl, identity: String(secret.identity ?? "") }
      : typeof secret.value === "string" ? { value: secret.value } : {};
  }
  const env: Record<string, EnvItem> = {};
  for (const item of Array.isArray(container.env) ? (container.env as Json[]) : []) {
    const variable = object(item);
    const name = String(variable.name ?? "");
    env[name] = typeof variable.secretRef === "string" && variable.secretRef ? { secretRef: variable.secretRef } : { value: variable.value == null ? "" : String(variable.value) };
  }
  return {
    image: container.image,
    cpu: resources.cpu,
    memory: resources.memory,
    minReplicas: scale.minReplicas,
    maxReplicas: scale.maxReplicas,
    scaleRules: scale.rules ?? [],
    ingress: { external: ingress.external, targetPort: ingress.targetPort, transport: ingress.transport, allowInsecure: ingress.allowInsecure },
    activeRevisionsMode: configuration.activeRevisionsMode,
    environmentId: properties.environmentId ?? properties.managedEnvironmentId,
    identityType: identity.type,
    identities: Object.keys(object(identity.userAssignedIdentities)),
    secrets,
    env,
    volumeMounts: container.volumeMounts ?? [],
    volumes: template.volumes ?? [],
    probes: container.probes ?? [],
    terminationGracePeriodSeconds: template.terminationGracePeriodSeconds,
  };
}

/** One setting of the app, flattened for the comparison. */
type Setting =
  | { kind: "plain"; value: unknown; caseless?: boolean; show?: (value: unknown) => string }
  | { kind: "secret"; value?: string };

const resourceName = (id: unknown) => String(id).split("/").pop() ?? String(id);

/**
 * A value of an environment variable that looks like a secret: the name ends in KEY, TOKEN, SECRET, PASSWORD or
 * CONNECTION_STRING, or the value has a credential (a URL with a user and password, an account key, a SAS signature,
 * a JWT, a bearer token, a long run of key characters). Such a value is never printed, only compared by hash.
 */
export function secretLooking(name: string, value: string): boolean {
  if (/(^|_)(KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CONNECTION_STRING|SAS)$/i.test(name)) return true;
  if (/AccountKey=|SharedAccessSignature=|[?&]sig=|^Bearer\s/i.test(value)) return true;
  if (/:\/\/[^/\s:@]+:[^/\s@]+@/.test(value)) return true;
  if (/^eyJ[\w-]+\.[\w-]+\./.test(value)) return true;
  const uuids = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(,[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})*$/i;
  return !uuids.test(value) && /^[A-Za-z0-9+/_-]{32,}={0,2}$/.test(value);
}

function flatten(app: AppShape, secretNames: Set<string>): Map<string, Setting> {
  const out = new Map<string, Setting>();
  const plain = (key: string, value: unknown, extra: { caseless?: boolean; show?: (value: unknown) => string } = {}) => out.set(key, { kind: "plain", value, ...extra });
  plain("image", app.image);
  plain("resources.cpu", app.cpu === undefined ? undefined : Number(app.cpu));
  plain("resources.memory", app.memory);
  plain("scale.minReplicas", app.minReplicas);
  plain("scale.maxReplicas", app.maxReplicas);
  plain("scale.rules", app.scaleRules);
  plain("ingress.external", app.ingress.external);
  plain("ingress.targetPort", app.ingress.targetPort);
  plain("ingress.transport", app.ingress.transport, { caseless: true });
  plain("ingress.allowInsecure", app.ingress.allowInsecure);
  plain("revisions.mode", app.activeRevisionsMode, { caseless: true });
  plain("environment", app.environmentId, { caseless: true, show: resourceName });
  plain("identity.type", app.identityType, { caseless: true });
  for (const id of app.identities) plain(`identity ${resourceName(id).toLowerCase()}`, id, { caseless: true, show: resourceName });
  for (const [name, secret] of Object.entries(app.secrets)) {
    if ("keyVaultUrl" in secret) plain(`secret ${name}`, secret, { caseless: true, show: (value) => `Key Vault ${(value as { keyVaultUrl: string }).keyVaultUrl} (identity ${resourceName((value as { identity: string }).identity)})` });
    else out.set(`secret ${name}`, { kind: "secret", value: secret.value });
  }
  for (const [name, item] of Object.entries(app.env)) {
    if ("secretRef" in item) plain(`env ${name}`, { secretRef: item.secretRef }, { show: (value) => `secret ref ${(value as { secretRef: string }).secretRef}` });
    else if (secretNames.has(name) || secretLooking(name, item.value)) out.set(`env ${name}`, { kind: "secret", value: item.value });
    else plain(`env ${name}`, item.value, { caseless: item.value.startsWith("/subscriptions/") });
  }
  plain("volumes", app.volumes);
  plain("volumeMounts", app.volumeMounts);
  plain("probes", app.probes);
  plain("terminationGracePeriodSeconds", app.terminationGracePeriodSeconds);
  return out;
}

/** The live value with only the keys that the planned value has (Azure adds defaults that the template does not set). */
function project(live: unknown, planned: unknown): unknown {
  if (Array.isArray(planned) && Array.isArray(live)) return live.map((item, index) => (index < planned.length ? project(item, planned[index]) : item));
  if (planned && typeof planned === "object" && live && typeof live === "object" && !Array.isArray(planned) && !Array.isArray(live)) {
    return Object.fromEntries(Object.keys(planned).map((key) => [key, project((live as Json)[key], (planned as Json)[key])]));
  }
  return live;
}

const canonical = (value: unknown, caseless: boolean) => {
  const text = JSON.stringify(value ?? null);
  return caseless ? text.toLowerCase() : text;
};

const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");

function show(setting: Setting & { kind: "plain" }, value: unknown): string {
  if (setting.show) return setting.show(value);
  if (value === undefined) return "(not set)";
  return typeof value === "string" ? (value === "" ? '""' : value) : JSON.stringify(value);
}

export type PlanRow = { key: string; status: "same" | "changed" | "added" | "removed" | "not comparable"; text: string };

/**
 * The comparison of the planned app with the live app (null: there is none). `secretNames`: variables that are secret
 * whatever their name or value (SAND_DB_URL from the secret SAND_STORE_URL). A secret is shown only as `<secret, same>`,
 * `<secret, changed>`, `<secret>` (added or removed) or `<secret, not comparable>` (the live value cannot be read).
 */
export function diffControlApp(planned: AppShape, live: AppShape | null, secretNames: Set<string> = new Set()): PlanRow[] {
  const want = flatten(planned, secretNames);
  const have = live ? flatten(live, secretNames) : new Map<string, Setting>();
  const rows: PlanRow[] = [];
  for (const [key, setting] of want) {
    const old = have.get(key);
    if (setting.kind === "secret" || old?.kind === "secret") {
      // Compared by hash, here, and only when both values can be read (`az containerapp show` gives no secret value).
      const now = typeof setting.value === "string" ? setting.value : undefined;
      const before = old && typeof old.value === "string" ? old.value : undefined;
      if (!old) rows.push({ key, status: "added", text: "<secret>" });
      else if (now === undefined || before === undefined) rows.push({ key, status: "not comparable", text: "<secret, not comparable>" });
      else if (hash(now) === hash(before)) rows.push({ key, status: "same", text: "<secret, same>" });
      else rows.push({ key, status: "changed", text: "<secret, changed>" });
      continue;
    }
    if (!old || (old.value === undefined && setting.value !== undefined)) {
      rows.push({ key, status: "added", text: show(setting, setting.value) });
      continue;
    }
    const before = project(old.value, setting.value);
    if (canonical(before, Boolean(setting.caseless)) === canonical(setting.value, Boolean(setting.caseless))) {
      rows.push({ key, status: "same", text: show(setting, setting.value) });
    } else {
      rows.push({ key, status: "changed", text: `${show(setting, before)} -> ${show(setting, setting.value)}` });
    }
  }
  for (const [key, setting] of have) {
    if (want.has(key)) continue;
    rows.push({ key, status: "removed", text: setting.kind === "secret" ? "<secret>" : show(setting, setting.value) });
  }
  return rows;
}

/** The number of changes of a plan: changed + added + removed. */
export function planChanges(rows: PlanRow[]): number {
  return rows.filter((row) => row.status === "changed" || row.status === "added" || row.status === "removed").length;
}

/** The text of SAND_SERVICES (URLs and audiences, no secret) as indented JSON, or "(not set)". */
function servicesText(app: AppShape | null): string {
  const item = app?.env.SAND_SERVICES;
  if (!item) return "(not set)";
  if ("secretRef" in item) return `(secret ref ${item.secretRef})`;
  try {
    return JSON.stringify(JSON.parse(item.value), null, 2);
  } catch {
    return item.value;
  }
}

/**
 * The feed catalog with the ID form of each Azure Artifacts feed in `paths` (docs/package-feeds.md, section 5.1). The
 * script reads the IDs with the Azure DevOps token of the person who deploys; it changes nothing in Azure DevOps. A
 * read that fails (in GitHub Actions it fails by design: the workflow identity is not in Azure DevOps) leaves the feed
 * as it is: a feed with an ID path in the profile is fine; a feed with none gets a warning with the path to add (a NuGet
 * restore fails on the ID paths without it). No token is printed. Reads only: the deploy and the plan both use it.
 */
export async function feedsWithIds(text: string, deps: { az: AzRun; fetch: (url: string, init?: RequestInit) => Promise<Response>; out: PlanOut }): Promise<string> {
  if (![...parseFeedCatalog(text).values()].some((entry) => !entry.public && entry.host === "pkgs.dev.azure.com")) return text;
  deps.out.log("\n== Package feeds: the IDs of the Azure Artifacts feeds");
  let token: string | null = null;
  let tokenError = "";
  try {
    token = await deps.az(["account", "get-access-token", "--resource", AZURE_DEVOPS_RESOURCE, "--query", "accessToken", "-o", "tsv"]);
  } catch (error) {
    // The error of az is its stderr (no token): one line.
    tokenError = `no Azure DevOps token: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim()}`;
  }
  const { text: out, added, unread } = await addFeedIdPaths(text, async (url) => {
    if (token === null) throw new Error(tokenError);
    const answer = await deps.fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual" });
    if (!answer.ok) throw new Error(`${new URL(url).pathname} gave HTTP ${answer.status}`);
    return (await answer.json()) as AzureFeedIds;
  });
  for (const line of added) deps.out.log(`  ${line}`);
  for (const message of feedIdGapMessages(unread)) {
    if (message.level === "warn") deps.out.warn(message.text);
    else deps.out.log(`  ${message.text}`);
  }
  return out;
}

/** The resource IDs of user-assigned managed identities in the subscription, by client ID. Reads only. */
export async function identityResourceIds(az: AzRun, subscription: string, clientIds: string[], source: string): Promise<string[]> {
  const ids: string[] = [];
  for (const clientId of clientIds) {
    const id = await az(["identity", "list", "--subscription", subscription, "--query", `[?clientId=='${clientId}'].id | [0]`, "-o", "tsv"]);
    if (!id) throw new Error(`${source} names the managed identity ${clientId}, but the subscription has no user-assigned managed identity with that client ID`);
    ids.push(id);
  }
  return ids;
}

const parseJson = <T>(text: string): T | null => {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

export type PlanDeps = {
  /** The Azure CLI. The plan wraps it in readOnlyAz. */
  az: AzRun;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  env: Record<string, string | undefined>;
  /** The service image of this checkout (`<registry>/sand-control:<tag>`) and the BuildKit mirror ("" when off). */
  image: string;
  buildkitImage: string;
  out: PlanOut;
};

/**
 * The plan: read Azure, compute the app, print the comparison and the last line `plan: N changes`. Gives the exit
 * code (0). Every az call goes through readOnlyAz.
 */
export async function runPlan(inputs: DeployInputs, deps: PlanDeps): Promise<number> {
  const { out } = deps;
  out.log("plan: reads only. No change in Azure or Entra, no image build, no upload, no role assignment.");
  out.log("plan: the settings of the service app; the registrations, the disk image, the release and the relay group are not compared.");
  const { appName, planned, live, rows } = await computePlan(inputs, deps);
  out.log(live ? `\n== The app ${appName}: live -> planned` : `\n== The app ${appName} is not there: the deploy makes it`);
  const width = "not comparable".length;
  for (const row of rows) out.log(`  ${row.status.padEnd(width)}  ${row.key}: ${row.text}`);
  out.log("\n== SAND_SERVICES (live)");
  out.log(servicesText(live));
  out.log("== SAND_SERVICES (planned)");
  out.log(servicesText(planned));
  const unknown = rows.filter((row) => row.status === "not comparable").length;
  if (unknown) out.log(`\n${unknown} secret value${unknown === 1 ? "" : "s"} not comparable (the live value cannot be read)`);
  out.log(`plan: ${planChanges(rows)} changes`);
  return 0;
}

/** The planned app, the live app (null: none) and the comparison. Reads only, through readOnlyAz. */
export async function computePlan(inputs: DeployInputs, deps: PlanDeps): Promise<{ appName: string; planned: AppShape; live: AppShape | null; rows: PlanRow[] }> {
  const az = readOnlyAz(deps.az);
  const { out } = deps;
  const { values, subscription, group, prefix } = inputs;
  const warn = (text: string) => out.warn(`warning: ${text}`);

  const account = parseJson<{ id?: string; tenantId?: string }>(
    await az(["account", "show", "--subscription", subscription, "--query", "{id:id,tenantId:tenantId}", "-o", "json"]),
  ) ?? {};
  const subscriptionId = account.id ?? subscription;
  const tenantId = account.tenantId ?? "";

  // The registrations: the profile names them (reuse), else the deploy finds them by name (or makes them).
  let clientId = values["entra-api-client-id"] ?? "";
  let cliClientId = values["entra-cli-client-id"] ?? "";
  if (!inputs.reuse) {
    const find = async (name: string) =>
      (parseJson<{ appId: string; displayName: string }[]>(await az(["ad", "app", "list", "--display-name", name, "-o", "json"], { allowFailure: true })) ?? []).find((app) => app.displayName === name)?.appId;
    clientId = (await find(values["app-name"]!)) ?? MADE_BY_DEPLOY;
    cliClientId = (await find(`${values["app-name"]!}-cli`)) ?? MADE_BY_DEPLOY;
  }

  // The base resources: what the template gives the app. A resource that is not there yet is made by the deploy.
  const location = values.location ?? (await az(["group", "show", "--subscription", subscription, "--name", group, "--query", "location", "-o", "tsv"], { allowFailure: true }));
  const identity = parseJson<{ id: string; clientId: string }>(
    await az(["identity", "show", "--subscription", subscription, "--resource-group", group, "--name", `${prefix}-control-id`, "--query", "{id:id,clientId:clientId}", "-o", "json"], { allowFailure: true }),
  );
  const environment = parseJson<{ id: string; defaultDomain: string }>(
    await az(["containerapp", "env", "show", "--subscription", subscription, "--resource-group", group, "--name", `${prefix}-env`, "--query", "{id:id,defaultDomain:properties.defaultDomain}", "-o", "json"], { allowFailure: true }),
  );
  const vaultStart = `${prefix.replaceAll("-", "").slice(0, 7)}-kv-`;
  const vault = (parseJson<{ name: string; vaultUri: string }[]>(
    await az(["keyvault", "list", "--subscription", subscription, "--resource-group", group, "--query", "[].{name:name,vaultUri:properties.vaultUri}", "-o", "json"], { allowFailure: true }),
  ) ?? []).find((item) => item.name.startsWith(vaultStart));
  const storageStart = `${prefix.replaceAll("-", "")}st`.slice(0, 24);
  const storage = (parseJson<{ name: string }[]>(
    await az(["storage", "account", "list", "--subscription", subscription, "--resource-group", group, "--query", "[].{name:name}", "-o", "json"], { allowFailure: true }),
  ) ?? []).find((item) => item.name.startsWith(storageStart));
  const namedIdentity = async (name: string) =>
    parseJson<{ id: string; clientId: string }>(
      await az(["identity", "show", "--subscription", subscription, "--resource-group", group, "--name", name, "--query", "{id:id,clientId:clientId}", "-o", "json"], { allowFailure: true }),
    ) ?? undefined;
  const adoGitIdentity = inputs.azureDevOpsGitIdentity ? await namedIdentity(`${prefix}-ado-git-id`) : undefined;
  const feedsIdentity = inputs.feedsIdentity ? await namedIdentity(`${prefix}-feeds-id`) : undefined;

  // The values of the steps of the deploy, from the same functions (reads only).
  const feedsText = inputs.feedCatalog.size > 0 ? await feedsWithIds(values.feeds!, { az, fetch: deps.fetch, out }) : "";
  const identityIds = async (clientIds: string[], source: string) => {
    try {
      return await identityResourceIds(az, subscription, clientIds, source);
    } catch (error) {
      warn(`the deploy would stop here: ${(error as Error).message}`);
      return [];
    }
  };
  const gitIdentityIds = await identityIds(inputs.gitIdentityClientIds, '"gitApps"');
  const feedIdentityIds = await identityIds(inputs.feedSources.identities, '"feeds" (credential.agent.managedIdentity)');
  const platformStatus = platformStatusParameters(deps.env);
  if (platformStatus.warning) warn(platformStatus.warning);

  const params = controlParameters(inputs, baseParameters(inputs, { id: "", type: "User" }), {
    image: deps.image,
    tenantId,
    clientId,
    cliClientId,
    feedsText,
    gitIdentityIds,
    feedIdentityIds,
    identities: inputs.identitySettings ? JSON.stringify(inputs.identitySettings) : "",
    platformStatus,
    buildkitImage: deps.buildkitImage,
  });
  const planned = plannedControlApp(params, {
    subscriptionId,
    resourceGroup: group,
    resourceGroupLocation: location || MADE_BY_DEPLOY,
    vaultUri: vault?.vaultUri ?? `${MADE_BY_DEPLOY}/`,
    storageName: storage?.name ?? MADE_BY_DEPLOY,
    identityId: identity?.id ?? `${MADE_BY_DEPLOY} ${prefix}-control-id`,
    identityClientId: identity?.clientId ?? MADE_BY_DEPLOY,
    environmentId: environment?.id ?? MADE_BY_DEPLOY,
    environmentDomain: environment?.defaultDomain ?? MADE_BY_DEPLOY,
    ...(adoGitIdentity ? { adoGitIdentity } : {}),
    ...(feedsIdentity ? { feedsIdentityId: feedsIdentity.id } : {}),
  });

  const appName = `${prefix}-control`;
  const live = liveControlApp(await az(["containerapp", "show", "--subscription", subscription, "--resource-group", group, "--name", appName, "-o", "json"], { allowFailure: true }));
  // SAND_DB_URL from the secret SAND_STORE_URL is not printed (as the deploy does not print it).
  const rows = diffControlApp(planned, live, new Set(inputs.storeUrlFromEnv ? ["SAND_DB_URL"] : []));
  return { appName, planned, live, rows };
}
