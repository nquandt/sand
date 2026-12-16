import { parseFeedCatalog } from "../src/control/feeds.ts";
import { AZURE_DEVOPS_RESOURCE } from "../src/control/azure-devops.ts";
import { gatewayKeyVariable, type McpGateway, parseGateways } from "../src/contract/gateway.ts";
import { parseMcpCatalog } from "../src/control/gateways.ts";
import { parseTokenAudienceDeny } from "../src/control/agents.ts";
import { parseArgs } from "node:util";
import { basename, dirname } from "node:path";
import { parseServices, parseWebOrigins } from "../src/control/identity.ts";
import { parseGitRepositories, parseGitRepositoriesText } from "@sand/repo-key/pattern";


const options = {
  config: { type: "string" },
  subscription: { type: "string" },
  "resource-group": { type: "string" },
  registry: { type: "string" },
  location: { type: "string" },
  prefix: { type: "string", default: "sand" },
  "app-name": { type: "string", default: "sand-control-plane" },
  "entra-api-client-id": { type: "string" },
  "entra-cli-client-id": { type: "string" },
  "entra-scope": { type: "string" },
  "allowed-users": { type: "string" },
  "admin-users": { type: "string" },
  "budget-amount": { type: "string" },
  "budget-email": { type: "string" },
  "budget-start-date": { type: "string" },
  "budget-end-date": { type: "string" },
  store: { type: "string", default: "sqlite" },
  "sync-interval": { type: "string", default: "1s" },
  "min-replicas": { type: "string", default: "0" },
  "github-client-id": { type: "string", default: "" },
  "github-app-id": { type: "string", default: "" },
  "github-app-key": { type: "string", default: "" },
  "azure-devops-orgs": { type: "string", default: "" },
  "azure-devops-git-identity": { type: "boolean", default: false },
  // The repository list of the deployment (docs/repository-approvals.md): JSON { read, write, outside }.
  "git-repositories": { type: "string" },
  // The feed catalog of the deployment (docs/package-feeds.md): JSON name to entry, no secret. SAND_FEEDS.
  feeds: { type: "string" },
  // Make the managed identity "<prefix>-feeds-id": the credential of feeds for agent work.
  "feeds-identity": { type: "boolean", default: false },
  "sandbox-group": { type: "string", default: "" },
  "sandbox-resource-group": { type: "string" },
  "sandbox-region": { type: "string" },
  "sandbox-image": { type: "string", default: "sand-base" },
  identities: { type: "string" },
  "release-dir": { type: "string" },
  services: { type: "string" },
  "person-clients": { type: "string" },
  "web-origins": { type: "string" },
  // The audiences that no sandbox gets a token for (SAND_TOKEN_AUDIENCE_DENY, docs/agent-identity.md).
  "token-audience-deny": { type: "string" },
  gateway: { type: "string" },
  "notify-teams": { type: "boolean", default: false },
  "mcp-servers": { type: "string" },
  "no-release": { type: "boolean", default: false },
  "no-web": { type: "boolean", default: false },
  "apps-only": { type: "boolean", default: false },
  "skip-entra": { type: "boolean", default: false },
  "base-image": { type: "boolean", default: false },
  // Make the disk image only when the newest one is missing or has an older recipe (the deploy-poc workflow).
  "base-image-if-needed": { type: "boolean", default: false },
  // A disk image under a test name, made the same way, and nothing else: no service, no settings (stageImagePlan).
  "stage-image": { type: "string" },
  // The base image in a registry, by digest (ghcr.io/<owner>/sand-base@sha256:<digest>): the disk image is made from it
  // (aca --image), not built by the platform from this checkout (aca --source). GitHub Actions builds it (deploy-poc.yml).
  "base-image-ref": { type: "string" },
  // The relay of the Docker tunnel (docs/docker-design.md, "Slice 3 of the relay: built"). Off by default.
  "docker-relay": { type: "boolean", default: false },
  "relay-address-space": { type: "string", default: "10.61.0.0/16" },
  // A copy of the pinned BuildKit image (moby/buildkit, by digest) in the registry of the deployment: the Docker hosts
  // pull it from there first, Docker Hub after (docs/docker-design.md, "The mirror of the builder image"). Off by default.
  "buildkit-mirror": { type: "boolean", default: false },
  // "local": build a missing image with the local docker buildx and push it (no CI). Not set: the image must be there.
  build: { type: "string" },
  // Show what the deploy would change on the service app, compared with the live app, and change nothing
  // (scripts/deploy-plan.ts). A flag only: a profile cannot set it.
  plan: { type: "boolean", default: false },
  // Obsolete since 0.12.3: the platform builds the disk image from the source, with no pull. Accepted and ignored.
  "disk-identity": { type: "string" },
} as const;

// Profiles contain deployment identifiers and paths, never credentials. Unknown fields are rejected.
const fields = {
  subscription: "subscription", resourceGroup: "resource-group", registry: "registry", location: "location",
  prefix: "prefix", appName: "app-name", entraApiClientId: "entra-api-client-id", entraCliClientId: "entra-cli-client-id",
  entraScope: "entra-scope", allowedUsers: "allowed-users", budgetAmount: "budget-amount", budgetEmail: "budget-email",
  adminUsers: "admin-users", budgetStartDate: "budget-start-date", budgetEndDate: "budget-end-date",
  store: "store", syncInterval: "sync-interval", minReplicas: "min-replicas", githubClientId: "github-client-id",
  githubAppId: "github-app-id", githubAppKey: "github-app-key", azureDevOpsOrgs: "azure-devops-orgs", azureDevOpsGitIdentity: "azure-devops-git-identity", feedsIdentity: "feeds-identity", sandboxGroup: "sandbox-group",
  sandboxResourceGroup: "sandbox-resource-group", sandboxRegion: "sandbox-region", sandboxImage: "sandbox-image",
  identities: "identities", releaseDir: "release-dir", services: "services",
  personClients: "person-clients", webOrigins: "web-origins", gateway: "gateway", gateways: "gateway",
  mcpServers: "mcp-servers", noRelease: "no-release", noWeb: "no-web", appsOnly: "apps-only",
  baseImage: "base-image", baseImageIfNeeded: "base-image-if-needed", stageImage: "stage-image", baseImageRef: "base-image-ref", diskIdentity: "disk-identity",
  dockerRelay: "docker-relay", relayAddressSpace: "relay-address-space", buildkitMirror: "buildkit-mirror",
  notifyTeams: "notify-teams",
  gitRepositories: "git-repositories", tokenAudienceDeny: "token-audience-deny", feeds: "feeds",
} as const;

/**
 * Options that sand no longer has. A profile field or a flag of this list stops the deploy with this text, not with
 * the generic "unknown" error, so the operator finds the upgrade note.
 */
const REMOVED: Record<string, { flag: string; field: string; reason: string }> = {
  githubBot: {
    flag: "--github-bot",
    field: "githubBot",
    reason:
      "the GitHub bot operations (sand-github, SAND_GITHUB_BOT) were removed in 0.17.0. GitHub work from a sandbox goes " +
      "through the GitHub tools of the MCP gateway (docs/git.md, docs/mcp.md). Remove the option, and read " +
      "docs/upgrades/0.17.0.md",
  },
  switchboard: {
    flag: "--switchboard",
    field: "switchboard",
    reason:
      "Sand no longer deploys Switchboard (removed in 0.19.0). Switchboard is a product of its own: deploy it from its " +
      "repository (nquandt/switchboard), and set the profile field gateway to { url, auth } of that Switchboard. Remove the " +
      "option, and read docs/upgrades/0.19.0.md",
  },
};

/** The text of a profile store or a flag `--store postgres`: the PostgreSQL store is removed. */
export const POSTGRES_REMOVED =
  "PostgreSQL is no longer supported; Sand uses SQLite with Litestream. Remove the store option (or set it to sqlite). " +
  "There is no migration tool for the data of a PostgreSQL deployment: read the upgrade note of the release that " +
  "removed it (docs/upgrades, \"PostgreSQL store removed\") before a deploy";

/**
 * The other store (docs/control-plane.md, "The two stores"): the profile field `store: { "url": "https://<host>/<db>/" }`,
 * a sqliteless database over Hrana. The token is never in the profile: the deploy reads it from SAND_DB_TOKEN.
 */
export function parseStoreUrl(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error('store must be "sqlite" or an object { "url": "https://<host>/<db>/" }');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key === "token" || key === "authToken") throw new Error(`store.${key} is refused: the token is not in the profile; give it in the environment variable SAND_DB_TOKEN`);
    if (key !== "url") throw new Error(`store has an unknown field "${key}"`);
  }
  let url: URL;
  try {
    if (typeof raw.url !== "string") throw new Error();
    url = new URL(raw.url);
  } catch {
    throw new Error('store.url must be the HTTPS URL of the sqliteless database, for example "https://<host>/sand/"');
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("store.url must be an HTTPS URL without credentials, query, or fragment");
  }
  if (url.pathname === "/" || !url.pathname.endsWith("/")) throw new Error('store.url must name the database with a path that ends with "/", for example "https://<host>/sand/"');
  return url.href;
}

/**
 * The template parameters of the store: none for the file store (the parameters stay as before), else the URL and the
 * token from the environment (SAND_DB_TOKEN; the release workflow gives the secret). The token is never in a message.
 */
export function storeParameters(storeUrl: string | undefined, env: Record<string, string | undefined>): { storeUrl: string; storeToken: string } | Record<string, never> {
  if (!storeUrl) return {};
  const token = env.SAND_DB_TOKEN?.trim() ?? "";
  if (!token) {
    throw new Error("the profile sets store.url (sqliteless), but the environment variable SAND_DB_TOKEN is missing or empty: " +
      "set it to the bearer token of the database (it is never in the profile)");
  }
  return { storeUrl, storeToken: token };
}

/** The text of a profile or a flag with `gateway: "bundled"`, removed in 0.19.0. */
export const BUNDLED_REMOVED =
  'gateway "bundled" is removed: Sand no longer deploys Switchboard (0.19.0). Deploy Switchboard from its repository ' +
  "(nquandt/switchboard), and set gateway to the gateway object of that Switchboard, { url, auth } (docs/mcp.md). " +
  "Read docs/upgrades/0.19.0.md";

/** Throws the removal text when the profile has a removed field or the arguments have a removed flag. */
function refuseRemoved(args: string[], raw: Record<string, unknown> | undefined): void {
  for (const item of Object.values(REMOVED)) {
    if (raw && Object.hasOwn(raw, item.field)) throw new Error(`the deployment config field ${item.field} is removed: ${item.reason}`);
    if (args.some((arg) => arg === item.flag || arg.startsWith(`${item.flag}=`))) throw new Error(`the flag ${item.flag} is removed: ${item.reason}`);
  }
}

/**
 * The warning of a deploy with Git hosts and no repository list (Q5 and section 9 of docs/repository-approvals.md):
 * no list is no limit, as before. Null: a list, or no Git host.
 */
export function gitRepositoriesWarning(values: { "git-repositories"?: string; "github-client-id"?: string; "azure-devops-orgs"?: string }): string | null {
  if (values["git-repositories"] !== undefined || !(values["github-client-id"] || values["azure-devops-orgs"])) return null;
  return "All repositories that a login can read are open to sandboxes. Set gitRepositories to limit them (docs/repository-approvals.md)";
}

/** The names of the services with an MCP relay, from the services value. Not an agent host: its relay is only for a session that names it. */
function relayNames(services: string | undefined): string[] {
  if (!services) return [];
  return (JSON.parse(services) as { name?: string; relay?: { mcp?: boolean }; agentHost?: unknown }[]).filter((item) => item.relay?.mcp === true && item.name && !item.agentHost).map((item) => item.name!);
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


type ProfileRelay = { url: string; audience: string; mcp?: boolean };

type ProfileService = { appId: string; name: string; modes: ("app" | "delegated" | "agent-host")[]; relay?: ProfileRelay; agentHost?: { identities: string[] } };

function profileServices(value: unknown): ProfileService[] {
  if (!Array.isArray(value)) throw new Error('services must be a JSON array of { appId, mode, name?, relay?, agentHost? }');
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error('services entries must be { appId, mode, name? }');
    const item = entry as Record<string, unknown>;
    if (Object.keys(item).some((key) => !["appId", "mode", "name", "relay", "agentHost"].includes(key))) {
      throw new Error("services entries allow only appId, mode, name, relay, and agentHost");
    }
    if (typeof item.appId !== "string" || !uuid.test(item.appId)) throw new Error("services appId must be an Entra app client-ID GUID");
    // An agent host that also acts for people (R-7, docs/agent-host.md section 15): "mode": ["agent-host", "app"].
    const hostModes = Array.isArray(item.mode) && item.mode.length === 2 && item.mode.includes("agent-host") && item.mode.includes("app");
    if (Array.isArray(item.mode) && !hostModes) throw new Error('services mode can be a list only as ["agent-host", "app"]');
    if (!hostModes && item.mode !== "app" && item.mode !== "delegated" && item.mode !== "agent-host") throw new Error('services mode must be "app", "delegated", "agent-host" or ["agent-host", "app"]');
    if (item.name !== undefined && (typeof item.name !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(item.name))) {
      throw new Error("services name must match [a-z][a-z0-9-]{0,39}");
    }
    const appId = item.appId.toLowerCase();
    if (seen.has(appId)) throw new Error(`services has the app ${appId} more than once`);
    seen.add(appId);
    const name = typeof item.name === "string" ? item.name : `service-${appId.slice(0, 8)}`;
    // An agent host (docs/agent-host.md): the same check as at the start of the control plane (SAND_SERVICES).
    if (hostModes || item.mode === "agent-host" || item.agentHost !== undefined) {
      const modes = (hostModes ? ["agent-host", "app"] : [item.mode]) as ("agent-host" | "app")[];
      try {
        const [checked] = parseServices(JSON.stringify([{ appId, name, modes, agentHost: item.agentHost, ...(item.relay !== undefined ? { relay: item.relay } : {}) }]));
        return { appId, name, modes, agentHost: checked!.agentHost!, ...(checked!.relay ? { relay: checked!.relay } : {}) };
      } catch (error) {
        const message = error instanceof Error ? error.message.replace(/^SAND_SERVICES: /, "") : String(error);
        throw new Error(`services agentHost of ${name}: ${message.startsWith("SAND_SERVICES must") ? "agentHost must be { identities: [...] }" : message}`);
      }
    }
    const mode = item.mode as "app" | "delegated";
    if (item.relay === undefined) return { appId, name, modes: [mode] };
    const relay = item.relay as ProfileRelay;
    // The same check as at the start of the control plane (SAND_SERVICES): https, no userinfo, query or fragment.
    try {
      const [checked] = parseServices(JSON.stringify([{ appId, name, modes: [mode], relay }]));
      return { appId, name, modes: [mode], relay: checked!.relay! };
    } catch (error) {
      const message = error instanceof Error ? error.message.replace(/^SAND_SERVICES: /, "") : String(error);
      throw new Error(`services relay of ${name}: ${message.startsWith("SAND_SERVICES must") ? "relay must be { url, audience, mcp? }" : message}`);
    }
  });
}

function profileClientIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && uuid.test(id))) {
    throw new Error("personClients must be a JSON array of Entra app client-ID GUIDs");
  }
  return [...new Set((value as string[]).map((id) => id.toLowerCase()))];
}

function allowedUsers(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((id) => typeof id !== "string" || !uuid.test(id))) {
    throw new Error("allowedUsers / --allowed-users must be a nonempty JSON array of Entra user object-ID UUIDs");
  }
  return [...new Set((value as string[]).map((id) => id.toLowerCase()))];
}

/**
 * The JSON of a list of users. Windows PowerShell 5.1 takes the inner double quotes out of an argument of a program:
 * `'["<id>"]'` comes as `[<id>]`, which is not JSON. The message says what to do.
 */
function userList(text: string, name: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name} is not JSON: ${text}. Give a JSON array of object IDs, for example '["<id>"]'; in Windows PowerShell 5.1 the quotes go away, so use allowedUsers and adminUsers in a --config profile`);
  }
}

function adminUsers(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !uuid.test(id))) {
    throw new Error("adminUsers / --admin-users must be a JSON array of Entra user object-ID UUIDs");
  }
  return [...new Set((value as string[]).map((id) => id.toLowerCase()))];
}

/**
 * The MCP gateways of a deploy profile (docs/mcp-design.md, section 3.1): `gateway` is "none" or one existing gateway,
 * such as a Switchboard that is deployed from its own repository (registered as "default" unless it has a name);
 * `gateways` is the long form, an array. The result is the value of SAND_GATEWAYS, checked as the control plane checks
 * it. Sand deploys no gateway: "bundled" was removed in 0.19.0.
 */
export function profileGateways(input: { one?: unknown; list?: unknown }): McpGateway[] {
  let list: unknown[];
  if (input.list !== undefined) {
    if (!Array.isArray(input.list)) throw new Error("gateways must be a JSON array of gateways (docs/mcp.md)");
    list = input.list;
  } else if (input.one === "none") {
    list = [];
  } else if (input.one === "bundled") {
    throw new Error(BUNDLED_REMOVED);
  } else if (input.one && typeof input.one === "object" && !Array.isArray(input.one)) {
    list = [{ name: "default", default: true, ...(input.one as Record<string, unknown>) }];
  } else {
    throw new Error('gateway must be a gateway object { url, auth, ... } or "none" (docs/mcp.md)');
  }
  return parseGateways(JSON.stringify(list));
}

/** The gateways of a deploy value (`values.gateway`, JSON of SAND_GATEWAYS). No value: no gateway. */
export function plannedGateways(value: string | undefined): McpGateway[] {
  if (value === undefined || value === "") return [];
  return JSON.parse(value) as McpGateway[];
}

/** The Key Vault secrets of the sharedKey gateways: secret `gateway-key-<name>` into SAND_GATEWAY_KEY_<NAME>. */
export function gatewayKeySecrets(gateways: McpGateway[]): { name: string; env: string }[] {
  return gateways.filter((gateway) => gateway.auth.kind === "sharedKey").map((gateway) => ({ name: `gateway-key-${gateway.name}`, env: gatewayKeyVariable(gateway.name) }));
}

/**
 * The `tar` call that unpacks `archive` into `dir` (both in one parent folder): names relative to the parent, never an
 * absolute path. On Windows the tar of Git (GNU tar) comes before the bsdtar of System32 in PATH, and GNU tar reads
 * `C:\...` as a remote `host:path` ("Cannot connect to C: resolve failed"); bsdtar has no `--force-local`. A relative
 * name works with both.
 */
export function tarExtractCall(archive: string, dir: string): { cwd: string; args: string[] } {
  const cwd = dirname(dir);
  if (dirname(archive) !== cwd) throw new Error(`the archive ${archive} is not next to ${dir}`);
  return { cwd, args: ["tar", "-xf", basename(archive), "-C", basename(dir)] };
}

/** The labels of a disk image of the sandbox group (`aca sandboxgroup disk list`). */
export type DiskImageLabels = { labels?: Record<string, string> };

/**
 * What the deploy does with the disk image (docs/deploy-new-tenant.md, section 4). `disk` is the newest ready disk
 * image of the name, or undefined when there is none. With `always` (`--base-image`) the deploy makes a new one; with
 * `ifNeeded` (`--base-image-if-needed`) only when there is none or its label `sand.recipe` is older than `recipe` (no
 * label counts as older). Else the deploy only gives a warning.
 */
export function diskImagePlan(
  disk: DiskImageLabels | undefined,
  recipe: number,
  mode: { always: boolean; ifNeeded: boolean },
): { build: boolean; message: string; warning: boolean } {
  const found = Number.parseInt(disk?.labels?.["sand.recipe"] ?? "", 10);
  const current = disk !== undefined && found >= recipe;
  const state = disk === undefined ? "no ready disk image" : `the recipe ${Number.isInteger(found) ? found : "(no label)"}`;
  if (mode.always) return { build: true, message: `newest disk image: ${state}; --base-image makes a new one (recipe ${recipe})`, warning: false };
  if (current) return { build: false, message: `the recipe ${found}; not made again`, warning: false };
  if (mode.ifNeeded) return { build: true, message: `${state}; this checkout has the recipe ${recipe}: making a new disk image`, warning: false };
  return {
    build: false,
    message: `${state}; this checkout has the recipe ${recipe}. To make a new disk image, run again with --base-image (or --base-image-if-needed)`,
    warning: true,
  };
}

/** The repository of the base image in the registry (GitHub Actions builds and pushes it; deploy-poc.yml, job "image"). */
export const BASE_REPOSITORY = "sand-base";

/**
 * The tags of the base image: `recipe-<recipe>` (one image for each recipe: the same tag is never built again) and the
 * release version. The deploy takes the image by digest, never by tag.
 */
export function baseImageTags(recipe: number, version: string): string[] {
  return [`recipe-${recipe}`, version];
}

/** An image by digest: `<registry>/<repository>@sha256:<64 hex>`, lower case. */
const IMAGE_BY_DIGEST = /^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+@sha256:[0-9a-f]{64}$/;

/**
 * The option `--base-image-ref` (profile "baseImageRef"): the base image by digest. A tag is refused, so the disk image
 * is the image that the workflow built and checked, and a moved tag cannot change it.
 */
export function parseBaseImageRef(value: string): string {
  const ref = value.trim();
  if (!IMAGE_BY_DIGEST.test(ref)) {
    throw new Error(`--base-image-ref: "${value}" is not an image by digest (<registry>/<repository>@sha256:<64 hex digits>, lower case; for example ghcr.io/<owner>/${BASE_REPOSITORY}@sha256:...)`);
  }
  return ref;
}

/**
 * The arguments of `aca sandboxgroup disk create` (after the global options): from the image `imageRef` (`--image`; a
 * public image needs no `--username`, `--token` or `--identity`), else from the build context in the working folder
 * (`--source .`; the platform builds images/base/Dockerfile). The labels are the same in both cases.
 */
export function diskCreateArgs(input: { group: string; name: string; recipe: number; version: string; imageRef?: string }): string[] {
  return [
    "sandboxgroup", "disk", "create", "--group", input.group, "--name", input.name,
    ...(input.imageRef ? ["--image", input.imageRef] : ["--source", "."]),
    "--label", `sand.recipe=${input.recipe}`, "--label", `sand.version=${input.version}`, "-o", "json",
  ];
}

/** A name of a disk image of the sandbox group: letters, digits, `.`, `_` and `-`, at most 63, a letter or digit first. */
const DISK_IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/**
 * The deploy option `--stage-image <name>` (profile "stageImage"; docs/deploy-new-tenant.md, "Test a new disk image
 * before everyone gets it"): the deploy makes a disk image of this checkout under the name, as `--base-image` does (the
 * labels `sand.recipe` and `sand.version`), and stops. It changes nothing else: not the registrations, the base
 * resources, the release, the service or its settings, so `SAND_AZURE_IMAGE` keeps the default name and no sandbox
 * gets the new image unless it asks for it (`sand new --image <name>`). Null: no `--stage-image`. Throws on a name that
 * is the default name of the service (that is `--base-image`), on a name that is not valid, with no sandbox group, and
 * with `--apps-only`. `notes`: the options of a full deploy that a staged deploy leaves out.
 */
export function stageImagePlan(values: {
  "stage-image"?: string;
  "sandbox-group"?: string;
  "sandbox-image"?: string;
  "base-image"?: boolean;
  "base-image-if-needed"?: boolean;
  "base-image-ref"?: string;
  "apps-only"?: boolean;
}): { name: string; notes: string[] } | null {
  const name = values["stage-image"];
  if (name === undefined) return null;
  if (!DISK_IMAGE_NAME.test(name)) {
    throw new Error(`--stage-image: "${name}" is not a disk image name (letters, digits, ".", "_" and "-", at most 63, a letter or digit first)`);
  }
  if (!values["sandbox-group"]) throw new Error("--stage-image needs --sandbox-group");
  if (name === (values["sandbox-image"] || "sand-base")) {
    throw new Error(
      `--stage-image ${name}: that is the default disk image of the service (--sandbox-image), which each new sandbox gets. ` +
        "Give a test name (for example sand-base-next), or deploy with --base-image to make the default image",
    );
  }
  if (values["apps-only"]) throw new Error("--stage-image and --apps-only cannot go together: each one does only its own step");
  const left = [
    ...(values["base-image"] ? ["--base-image"] : []),
    ...(values["base-image-if-needed"] ? ["--base-image-if-needed"] : []),
  ];
  const notes = [
    `--stage-image ${name}: only the disk image "${name}" is made; the service, its settings and the default disk image do not change`,
    ...(left.length ? [`--stage-image: ${left.join(" and ")} ${left.length === 1 ? "is" : "are"} left out (a deploy with no --stage-image makes the default disk image)`] : []),
    ...(values["base-image-ref"] ? [`--stage-image ${name}: made from the image ${values["base-image-ref"]} (--base-image-ref), not built from this checkout`] : []),
  ];
  return { name, notes };
}

/**
 * The managed identities of the sandbox group from `az resource show --ids <group> --query identity -o json`: the
 * Azure CLI prints nothing (or `null`) when the group has none. "system-assigned" and the names of user-assigned ones.
 */
export function sandboxGroupIdentityKinds(shown: string): string[] {
  const identity = ((shown.trim() ? JSON.parse(shown) : null) ?? {}) as { type?: string; userAssignedIdentities?: Record<string, unknown> | null };
  return [
    ...(/system/i.test(identity.type ?? "") ? ["system-assigned"] : []),
    ...Object.keys(identity.userAssignedIdentities ?? {}).map((id) => id.split("/").pop()!),
  ];
}

/**
 * Merge defaults, a JSON profile, then only explicitly supplied command-line flags. No Azure calls. A profile without
 * the field store takes the sqliteless URL from SAND_STORE_URL of env (a secret of the deploy workflow: the profile and
 * the log then do not name the host); the profile field wins, the same checks apply, and a flag --store sqlite wins
 * over both. storeUrlFromEnv is true when the URL came from there.
 */
export function parseDeploymentArgs(args: string[], profileText?: string, now = new Date(), env: Record<string, string | undefined> = {}) {
  const profile: Partial<Record<keyof typeof options, string | boolean>> = {};
  let storeUrl: string | undefined;
  if (profileText !== undefined) {
    const raw: unknown = JSON.parse(profileText);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("deployment config must be a JSON object");
    refuseRemoved(args, raw as Record<string, unknown>);
    for (const [field, value] of Object.entries(raw)) {
      if (!Object.hasOwn(fields, field)) throw new Error(`unknown deployment config field: ${field}`);
      const key = fields[field as keyof typeof fields];
      if (key === "allowed-users") {
        profile[key] = JSON.stringify(allowedUsers(value));
      } else if (key === "admin-users") {
        profile[key] = JSON.stringify(adminUsers(value));
      } else if (key === "services") {
        profile[key] = JSON.stringify(profileServices(value));
      } else if (key === "gateway") {
        profile[key] = JSON.stringify(profileGateways(field === "gateways" ? { list: value } : { one: value }));
      } else if (key === "git-repositories") {
        const list = parseGitRepositories(value);
        if (list) profile[key] = JSON.stringify(list);
      } else if (key === "feeds") {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("feeds must be a JSON object, feed name to entry (docs/package-feeds.md)");
        parseFeedCatalog(JSON.stringify(value));
        profile[key] = JSON.stringify(value);
      } else if (key === "mcp-servers") {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("mcpServers must be a JSON object of MCP entries (docs/mcp.md)");
        profile[key] = JSON.stringify(value);
      } else if (key === "person-clients") {
        profile[key] = JSON.stringify(profileClientIds(value));
      } else if (key === "web-origins") {
        profile[key] = JSON.stringify([...parseWebOrigins(JSON.stringify(value))]);
      } else if (key === "token-audience-deny") {
        const list = parseTokenAudienceDeny(JSON.stringify(value), "tokenAudienceDeny");
        if (list) profile[key] = JSON.stringify(list);
      } else if (key === "store" && typeof value === "object") {
        storeUrl = parseStoreUrl(value);
        profile[key] = "sqliteless";
      } else if (key === "budget-amount" || key === "min-replicas") {
        if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a number`);
        profile[key] = String(value);
      } else if (options[key].type === "boolean") {
        if (typeof value !== "boolean") throw new Error(`${field} must be a boolean`);
        profile[key] = value;
      } else {
        if (typeof value !== "string") throw new Error(`${field} must be a string`);
        profile[key] = value;
      }
    }
  }
  const envStoreUrl = env.SAND_STORE_URL?.trim();
  let storeUrlFromEnv = false;
  if (profile.store === undefined && envStoreUrl) {
    try {
      storeUrl = parseStoreUrl({ url: envStoreUrl });
    } catch (error) {
      throw new Error(`SAND_STORE_URL: ${(error as Error).message}`);
    }
    profile.store = "sqliteless";
    storeUrlFromEnv = true;
  }
  refuseRemoved(args, undefined);
  const parsed = parseArgs({ args, options, tokens: true });
  const explicit = new Set<string>(parsed.tokens.filter((token) => token.kind === "option").map((token) => token.name));
  const values = { ...parsed.values };
  for (const [key, value] of Object.entries(profile)) {
    if (!explicit.has(key)) Object.assign(values, { [key]: value });
  }
  if (explicit.has("services") && values.services !== undefined) {
    try {
      values.services = JSON.stringify(profileServices(JSON.parse(values.services)));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("services must be valid JSON");
      throw error;
    }
  }
  if (explicit.has("gateway") && values.gateway !== undefined) {
    let parsed: unknown = values.gateway;
    try {
      parsed = JSON.parse(values.gateway);
    } catch {
      // "none" (or the removed "bundled") as plain text.
    }
    values.gateway = JSON.stringify(profileGateways(Array.isArray(parsed) ? { list: parsed } : { one: parsed }));
  }
  const notes: string[] = [];
  if (explicit.has("git-repositories") && values["git-repositories"] !== undefined) {
    const list = parseGitRepositoriesText(values["git-repositories"], "--git-repositories");
    values["git-repositories"] = list ? JSON.stringify(list) : undefined;
  }
  // No gateway unless the profile names one: Sand deploys no gateway (0.19.0).
  values.gateway ??= "[]";
  if (values["mcp-servers"] !== undefined) {
    try {
      parseMcpCatalog(values["mcp-servers"], plannedGateways(values.gateway), relayNames(values.services));
    } catch (error) {
      throw new Error(`mcpServers: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (explicit.has("person-clients") && values["person-clients"] !== undefined) {
    try {
      values["person-clients"] = JSON.stringify(profileClientIds(JSON.parse(values["person-clients"])));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("person-clients must be valid JSON");
      throw error;
    }
  }
  if (explicit.has("token-audience-deny") && values["token-audience-deny"] !== undefined) {
    const list = parseTokenAudienceDeny(values["token-audience-deny"], "--token-audience-deny");
    values["token-audience-deny"] = list ? JSON.stringify(list) : undefined;
  }
  if (explicit.has("web-origins") && values["web-origins"] !== undefined) {
    try {
      values["web-origins"] = JSON.stringify([...parseWebOrigins(values["web-origins"])]);
    } catch (error) {
      throw new Error((error as Error).message);
    }
  }
  const serviceIds = values.services ? (JSON.parse(values.services) as { appId: string }[]).map((service) => service.appId) : [];
  const personIds = values["person-clients"] ? (JSON.parse(values["person-clients"]) as string[]) : [];
  const overlap = serviceIds.find((id) => personIds.includes(id));
  if (overlap) throw new Error(`services app ${overlap} cannot also be in personClients`);
  // Empty (a workflow with no image) is the same as not set: the disk image is built from the source.
  if (values["base-image-ref"] !== undefined) values["base-image-ref"] = values["base-image-ref"].trim() ? parseBaseImageRef(values["base-image-ref"]) : undefined;
  if (values["disk-identity"] !== undefined) {
    console.warn("warning: diskIdentity / --disk-identity is obsolete and has no effect: the disk image needs no identity (built from the source, or a public image of --base-image-ref)");
  }
  const users = allowedUsers(values["allowed-users"] === undefined ? undefined : userList(values["allowed-users"], "allowedUsers / --allowed-users"));
  values["allowed-users"] = JSON.stringify(users);
  values["admin-users"] = JSON.stringify(adminUsers(values["admin-users"] === undefined ? [] : userList(values["admin-users"], "adminUsers / --admin-users")));
  // A registry name is lower case (docker refuses "ghcr.io/Contoso"; a GitHub owner name can have capitals).
  if (values.registry !== undefined) values.registry = values.registry.toLowerCase();
  const reuse = Boolean(values["entra-api-client-id"] || values["entra-cli-client-id"]);
  if (reuse) {
    if (!values["entra-api-client-id"] || !values["entra-cli-client-id"] || !values["entra-scope"]) {
      throw new Error("reuse requires --entra-api-client-id, --entra-cli-client-id and --entra-scope together");
    }
    for (const key of ["entra-api-client-id", "entra-cli-client-id"] as const) {
      if (!uuid.test(values[key]!)) throw new Error(`--${key} must be an application client-ID UUID`);
      values[key] = values[key]!.toLowerCase();
    }
  } else if (values["skip-entra"]) {
    throw new Error("--skip-entra requires existing registrations: --entra-api-client-id, --entra-cli-client-id and --entra-scope");
  } else if (values["entra-scope"] && values["entra-scope"] !== "sand.use") {
    throw new Error("a custom --entra-scope requires explicit existing API and CLI client IDs");
  }
  values["entra-scope"] ??= "sand.use";
  if (!/^[A-Za-z0-9_.-]+$/.test(values["entra-scope"])) throw new Error("--entra-scope must be an exposed scope name, not a full OAuth URI");
  const serviceId = serviceIds.find((id) => id === values["entra-api-client-id"] || id === values["entra-cli-client-id"]);
  if (serviceId) throw new Error(`services app ${serviceId} cannot be the Sand API or CLI app`);
  if (values.build !== undefined && values.build !== "local") throw new Error("--build must be local (a build with the local docker buildx); CI builds the images otherwise");
  if (values.store === "postgres") throw new Error(POSTGRES_REMOVED);
  // The sqliteless store comes only from the profile (it has the URL); a flag --store sqlite wins over it.
  if (values.store === "sqliteless" && !explicit.has("store") && storeUrl) {
    // The file store's flags do not apply: the database service keeps its own lease and replica.
  } else if (values.store !== "sqlite") {
    throw new Error('--store must be sqlite (the file store); the sqliteless store is the profile field store: { "url": "https://<host>/<db>/" }');
  } else {
    storeUrl = undefined;
    storeUrlFromEnv = false;
  }
  if (!["0", "1"].includes(values["min-replicas"]!)) throw new Error("--min-replicas must be 0 or 1");
  let budget: { budgetAmount: number; budgetEmail: string; budgetStartDate: string; budgetEndDate: string } | undefined;
  if (["budget-amount", "budget-email", "budget-start-date", "budget-end-date"].some((key) => values[key as keyof typeof values] !== undefined)) {
    const amount = Number(values["budget-amount"]);
    const email = values["budget-email"];
    if (!Number.isSafeInteger(amount) || amount <= 0 || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error("budget requires a positive integer --budget-amount and valid --budget-email");
    }
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const latest = new Date(Date.UTC(now.getUTCFullYear() + 1, now.getUTCMonth(), 1));
    const start = values["budget-start-date"] ?? month.toISOString().slice(0, 10);
    const startTime = new Date(`${start}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-01$/.test(start) || !Number.isFinite(startTime.getTime()) || startTime.toISOString().slice(0, 10) !== start || startTime < month || startTime > latest) {
      throw new Error("budgetStartDate must be the first of this month or a month within the next 12 months (YYYY-MM-DD)");
    }
    const end = values["budget-end-date"] ?? new Date(Date.UTC(startTime.getUTCFullYear() + 10, startTime.getUTCMonth(), 1)).toISOString().slice(0, 10);
    const endTime = new Date(`${end}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || !Number.isFinite(endTime.getTime()) || endTime.toISOString().slice(0, 10) !== end || endTime <= startTime) {
      throw new Error("budgetEndDate must be a valid YYYY-MM-DD after budgetStartDate");
    }
    budget = { budgetAmount: amount, budgetEmail: email, budgetStartDate: `${start}T00:00:00Z`, budgetEndDate: `${end}T00:00:00Z` };
  }
  return { values, reuse, budget, notes, storeUrl, storeUrlFromEnv };
}

/** Values passed to Bicep; person callers always include the Sand CLI and web app client IDs. */
export function deploymentCallerEnvironment(
  values: { services?: string; "person-clients"?: string; "web-origins"?: string },
  cliClientId: string,
  webClientId: string,
) {
  const services = values.services === undefined ? undefined : JSON.parse(values.services) as { appId: string }[];
  const personClients = values["person-clients"] === undefined ? [] : JSON.parse(values["person-clients"]) as string[];
  const hasPersonPolicy = values["person-clients"] !== undefined || (services?.length ?? 0) > 0;
  const callers = services === undefined ? "" : JSON.stringify(services);
  const people = hasPersonPolicy
    ? JSON.stringify([...new Set([...personClients, cliClientId.toLowerCase(), webClientId.toLowerCase()])])
    : "";
  return { serviceCallers: callers, personClients: people, webOrigins: values["web-origins"] ?? "" };
}

/**
 * The status endpoint for the platform dashboard (platform ADR 0009): the key and the dashboard IDs from the
 * environment of the deploy (the release workflow gives the poc secret PLATFORM_STATUS_KEY and the variable
 * PLATFORM_DASHBOARD_IDS). Both or nothing: with only one, or a key that is not 64 hex characters, the service gets
 * neither, and the deploy shows a warning (never the key).
 */
export function platformStatusParameters(env: Record<string, string | undefined>): {
  platformStatusKey: string;
  platformDashboardIds: string;
  warning?: string;
} {
  const key = (env.PLATFORM_STATUS_KEY ?? "").trim().toLowerCase();
  const ids = (env.PLATFORM_DASHBOARD_IDS ?? "").split(",").map((id) => id.trim().toLowerCase()).filter(Boolean).join(",");
  const none = { platformStatusKey: "", platformDashboardIds: "" };
  if (!key && !ids) return none;
  if (!key || !ids) return { ...none, warning: "platform status: PLATFORM_STATUS_KEY and PLATFORM_DASHBOARD_IDS are both needed; the service gets neither" };
  if (!/^[0-9a-f]{64}$/.test(key)) return { ...none, warning: "platform status: PLATFORM_STATUS_KEY is not 64 hexadecimal characters; the service gets neither" };
  return { platformStatusKey: key, platformDashboardIds: ids };
}

/**
 * Check the address space of the relay VNet (`--relay-address-space`): an IPv4 CIDR of /16 to /23, thus room for the
 * /24 of the sandboxes and the /29 of the relay (infra/relay.bicep). Gives the CIDR, or throws.
 */
export function relayAddressSpace(value: string): string {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value.trim());
  const octets = match ? match.slice(1, 5).map(Number) : [];
  const bits = match ? Number(match[5]) : 0;
  if (!match || octets.some((octet) => octet > 255) || bits < 16 || bits > 23) {
    throw new Error(`--relay-address-space must be an IPv4 range of /16 to /23 (given: ${value})`);
  }
  const address = octets.reduce((sum, octet) => sum * 256 + octet, 0);
  if (address % 2 ** (32 - bits) !== 0) throw new Error(`--relay-address-space: ${value} is not the start of its range`);
  return value.trim();
}

/**
 * The files of the build context of the relay image, in the order of the digest: the Dockerfile and the supervisor of
 * images/relay at the root, and the locked source of sand-relay (tools/sand-relay) in `sand-relay/`.
 */
export const RELAY_IMAGE_FILES = [
  "Dockerfile",
  "relay-supervise",
  "sand-relay/Cargo.toml",
  "sand-relay/Cargo.lock",
  "sand-relay/rust-toolchain.toml",
  "sand-relay/src/main.rs",
  "sand-relay/src/token.rs",
] as const;

/** The path in the repository of a file of the relay build context (RELAY_IMAGE_FILES). */
export function relayImageSource(name: string): string {
  return name.startsWith("sand-relay/") ? `tools/${name}` : `images/relay/${name}`;
}

/** The restart policy of the relay container group (infra/relay.bicep): the idle exit of the supervisor stops it. */
export const RELAY_RESTART_POLICY = "OnFailure";

/**
 * The tag of the relay image: `<iroh-relay version>-<12 hexadecimal characters of the SHA-256 of its files>`
 * (RELAY_IMAGE_FILES). A change of the Dockerfile, of the supervisor or of the source of sand-relay gives a new tag,
 * thus one build for each content (as the vetted tools); the same content is never built twice.
 */
export function relayImageTag(version: string, files: Record<string, Uint8Array | string>): string {
  const hash = new Bun.CryptoHasher("sha256");
  for (const name of RELAY_IMAGE_FILES) {
    const data = files[name];
    if (data === undefined) throw new Error(`${relayImageSource(name)} is missing`);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return `${version}-${hash.digest("hex").slice(0, 12)}`;
}

/**
 * What the deploy does with the relay container group, from what is there (`az container show`; null: none):
 * - "create": none there.
 * - "keep": the same image and restart policy; no PUT (a PUT can restart a running group).
 * - "update": a new image; a PUT (a group that stopped is deployed as new).
 * - "recreate": another restart policy (before 0.23: `Always`). Azure cannot change the restart policy of a group in
 *   place: the deploy deletes the group, then the PUT makes it again.
 */
export function relayGroupPlan(current: { image?: string; restartPolicy?: string } | null, image: string): "create" | "keep" | "update" | "recreate" {
  if (!current) return "create";
  if ((current.restartPolicy ?? "Always").toLowerCase() !== RELAY_RESTART_POLICY.toLowerCase()) return "recreate";
  return current.image === image ? "keep" : "update";
}
/**
 * Wait for an Azure Container Instance operation to finish. For `properties.provisioningState`, ACI's terminal values
 * are `Succeeded` and `Failed`; `Stopped` is a container-group instance state, not a provisioning state. See
 * https://learn.microsoft.com/azure/container-instances/container-state.
 */
export async function waitForRelayProvisioningState(
  read: () => Promise<string>,
  options: { timeoutMs?: number; pollMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  const pollMs = options.pollMs ?? 5_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = now() + timeoutMs;
  let state = "unknown";
  for (;;) {
    state = (await read()).trim() || "unknown";
    const remaining = deadline - now();
    const terminal = /^(succeeded|failed)$/i.test(state);
    if (remaining < 0 || (!terminal && remaining <= 0)) {
      throw new Error(`the relay container group did not reach a terminal provisioning state within ${timeoutMs / 1000}s (last state: ${state}; expected Succeeded or Failed)`);
    }
    if (terminal) return state;
    await sleep(Math.min(pollMs, remaining));
  }
}

/** The answer of the Azure Artifacts feed API that the deploy reads: the IDs of the feed and of its project. */
export interface AzureFeedIds {
  id?: unknown;
  project?: { id?: unknown } | null;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An Azure Artifacts feed whose IDs the deploy could not read (docs/package-feeds.md, section 5.1). */
export interface FeedIdGap {
  /** The name of the feed in the catalog. */
  name: string;
  /** Why the read failed (a path and a status, never a token). */
  reason: string;
  /** The URL that gives the IDs: `project.id` and `id` of its answer. */
  url: string;
  /** The ID path to add to `paths`, with `<project ID>` and `<feed ID>` to fill in. */
  template: string;
  /** The ID path that `paths` of the feed already has, if any: then nothing is missing. */
  idPath?: string;
}

/**
 * Add the ID form of each Azure Artifacts feed to its `paths` (docs/package-feeds.md, section 5.1). The NuGet service
 * index of Azure Artifacts names its resources by ID (`/<org>/<project ID>/_packaging/<feed ID>/nuget/`), not by name,
 * so the route needs that prefix too. `read` gets `https://feeds.dev.azure.com/<org>/<project>/_apis/packaging/feeds/<feed>`
 * with the token of the person who deploys. Returns the new catalog text, the paths that it added, and the feeds whose
 * IDs it could not read (`unread`; the deploy goes on: in GitHub Actions the read fails by design, the identity of the
 * workflow is not in Azure DevOps).
 */
export async function addFeedIdPaths(text: string, read: (url: string) => Promise<AzureFeedIds>): Promise<{ text: string; added: string[]; unread: FeedIdGap[] }> {
  const catalog = parseFeedCatalog(text);
  const raw = JSON.parse(text) as Record<string, Record<string, unknown>>;
  const added: string[] = [];
  const unread: FeedIdGap[] = [];
  for (const entry of catalog.values()) {
    if (entry.public || entry.host !== "pkgs.dev.azure.com") continue;
    const match = /^\/([^/]+)\/(?:([^/]+)\/)?_packaging\/([^/]+)\/(nuget|npm|pypi|maven)\/$/i.exec(entry.prefixes[0]!);
    if (!match) continue;
    const [, org, project, feed, protocol] = match as unknown as [string, string, string | undefined, string, string];
    const url = `https://feeds.dev.azure.com/${org}/${project ? `${project}/` : ""}_apis/packaging/feeds/${feed}?api-version=7.1`;
    let path: string;
    try {
      const answer = await read(url);
      const feedId = typeof answer.id === "string" && ID.test(answer.id) ? answer.id : null;
      const projectId = answer.project ? (typeof answer.project.id === "string" && ID.test(answer.project.id) ? answer.project.id : null) : undefined;
      if (!feedId || projectId === null || (project && projectId === undefined)) throw new Error(`${new URL(url).pathname} gave no feed or project ID`);
      path = `/${org}/${projectId ? `${projectId}/` : ""}_packaging/${feedId}/${protocol}/`;
    } catch (error) {
      const guid = ID.source.slice(1, -1);
      const idForm = new RegExp(`^/[^/]+/${project ? `${guid}/` : ""}_packaging/${guid}/${protocol}/$`, "i");
      const idPath = entry.prefixes.find((prefix) => idForm.test(prefix) && prefix.split("/")[1]!.toLowerCase() === org.toLowerCase());
      unread.push({
        name: entry.name,
        reason: error instanceof Error ? error.message : String(error),
        url,
        template: `/${org}/${project ? "<project ID>/" : ""}_packaging/<feed ID>/${protocol}/`,
        ...(idPath ? { idPath } : {}),
      });
      continue;
    }
    if (entry.prefixes.some((prefix) => prefix.toLowerCase() === path.toLowerCase())) continue;
    const paths = Array.isArray(raw[entry.name]!.paths) ? (raw[entry.name]!.paths as string[]) : [];
    raw[entry.name]!.paths = [...paths, path];
    added.push(`${entry.name}: ${path}`);
  }
  const out = JSON.stringify(raw);
  parseFeedCatalog(out);
  return { text: out, added, unread };
}

/**
 * The messages of the deploy for the feeds whose IDs it could not read. A feed with an ID path in `paths` is fine
 * (info); a feed with none gets a warning with the path to add and the request that gives the IDs.
 */
export function feedIdGapMessages(gaps: FeedIdGap[]): { level: "info" | "warn"; text: string }[] {
  return gaps.map((gap) => {
    if (gap.idPath) {
      return { level: "info", text: `feed "${gap.name}": its IDs were not read (${gap.reason}); "paths" has the ID path ${gap.idPath}, so nothing is missing.` };
    }
    const project = gap.template.includes("<project ID>");
    return {
      level: "warn",
      text: [
        `warning: feed "${gap.name}": its IDs were not read (${gap.reason}), and "paths" of the feed in the profile has no ID path.`,
        `  Without it, NuGet downloads of the feed in the sandboxes fail with 401 (the service index names its resources by ID).`,
        `  Add to "paths" of "${gap.name}": "${gap.template}"`,
        `  The IDs: GET ${gap.url}`,
        `  (${project ? "project.id is <project ID>, id is <feed ID>" : "id is <feed ID>"}; for example: az rest --resource ${AZURE_DEVOPS_RESOURCE} --url "${gap.url}")`,
        `  In GitHub Actions this read fails by design (the workflow identity is not in Azure DevOps): keep the ID path in the profile (docs/package-feeds.md, section 5.1).`,
      ].join("\n"),
    };
  });
}

/**
 * The federated assertion of an OIDC login of a GitHub workflow (azure/login) lives about 5 minutes (AADSTS700024): a
 * login older than this is made again before the next Azure step.
 */
export const LOGIN_MAX_AGE_MS = 4 * 60_000;

/**
 * True in a GitHub workflow that can make a new OIDC login (azure/login with id-token: write, and the workflow gives
 * SAND_LOGIN_CLIENT_ID and SAND_LOGIN_TENANT_ID). Elsewhere (a person's computer, with the person's az login) false.
 */
export function githubOidcLoginAvailable(env: Record<string, string | undefined>): boolean {
  return Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN && env.SAND_LOGIN_CLIENT_ID && env.SAND_LOGIN_TENANT_ID);
}

/**
 * A function to call before each Azure step that can come after a long step. With `enabled` it calls `relogin` when
 * there has been no login yet (the login of the workflow is of an unknown age) or the last one is `maxAgeMs` old or
 * older; else it does nothing. `relogin` gives true when the login worked: a failed one is not counted, so the next
 * call tries again. Without `enabled` it never calls `relogin`.
 */
export function freshLogin(options: {
  enabled: boolean;
  relogin: () => Promise<boolean>;
  now?: () => number;
  maxAgeMs?: number;
}): () => Promise<void> {
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? LOGIN_MAX_AGE_MS;
  let last: number | undefined;
  return async () => {
    if (!options.enabled) return;
    if (last !== undefined && now() - last < maxAgeMs) return;
    const started = now();
    if (await options.relogin()) last = started;
  };
}
