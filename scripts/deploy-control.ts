#!/usr/bin/env bun
/**
 * Deploy the sand control plane to Azure (requirement OPS-1: one command).
 *
 *   bun scripts/deploy-control.ts --subscription <id> --resource-group <name> --registry ghcr.io/<owner> --allowed-users '["<Entra object ID>"]'
 *   bun scripts/deploy-control.ts --config /path/outside/repo/poc.json --release-dir <local-build>
 *
 * All modes require allowedUsers in the profile or --allowed-users '["<Entra object ID>"]'.
 * Reuse requires entraApiClientId, entraCliClientId, and entraScope (the exposed scope name).
 * Defaults < profile < explicitly supplied flags. Existing registrations are changed only additively.
 * Optional budgetAmount and budgetEmail configure resource-group actual-cost alerts at 50/80/100%.
 *
 * The script is safe to run again. It needs the Azure CLI with a sign-in that
 * can change the resource group and can make an app registration.
 * The sign-in can be a person or a service principal (for example the OIDC sign-in of a GitHub Actions workflow).
 *
 * With `--skip-entra` (reuse mode only), the script makes no Microsoft Graph call: it does not check or change
 * the registrations, and it does not add the SPA redirect addresses. Use it where the sign-in has no Graph
 * permission, after one deploy without it has set the registrations up (see docs/deploy-github-actions.md).
 *
 * The steps:
 * 1. The Entra app registration of the API, with the scope "sand.use".
 * 2. The base resources: identity, Key Vault, logs, Container Apps environment, store.
 * 3. The secrets in the Key Vault, only if they are not there.
 * 4. With `--sandbox-group`: the role of the service identity on the sandbox group.
 * 5. With `--identities`: the federated credential of the service identity on each blueprint.
 *    With `--github-app-key`, or "gitApps" in the identities file: the role "Key Vault Crypto User" of the
 *    service identity on each App key.
 * 6. With `--base-image` (or "baseImage": true in the profile) and `--sandbox-group`: a new disk image of
 *    `sand-base` in the sandbox group, built by the platform from the committed files of this checkout
 *    (`aca sandboxgroup disk create --source`), with the labels `sand.recipe` and `sand.version`. No registry
 *    and no pull, so the sandbox group needs no managed identity. The service uses the newest disk
 *    image of the name. With `--base-image-if-needed` (or "baseImageIfNeeded": true), the same, but only when the
 *    newest disk image is missing or has an older recipe ("not made again" otherwise); it stops if it cannot read
 *    the disk images. With either option the deployer gets the role "Container Apps SandboxGroup Data Owner" on the
 *    group (the disk images are data of the group). With neither, the script reads the recipe of the newest disk
 *    image and warns if it is older than the recipe of this checkout. In all cases the script warns if the sandbox
 *    group has a managed identity: each sandbox can get a token of that identity.
 *    With `--stage-image <name>` (or "stageImage" in the profile) and `--sandbox-group`: only a new disk image of this
 *    checkout under the test name, made as with `--base-image` (the same labels and data role), then the script stops.
 *    No other step runs: the service and its settings (SAND_AZURE_IMAGE) do not change, so only a sandbox made with
 *    `--image <name>` gets it, and its Docker host too (docs/deploy-new-tenant.md, "Test a new disk image before
 *    everyone gets it").
 * 7. The image of the service `sand-control:<tag>` must be in the registry: the deploy does not build it. GitHub Actions
 *    builds and pushes it (.github/workflows/deploy-poc.yml, job "image"). With `--build local`, the script builds a
 *    missing image with the local `docker buildx` and pushes it (a computer or a new tenant with no CI). No ACR Task.
 *    With `--docker-relay`: also the relay image `iroh-relay:<version>-<digest>` (sand-relay, built from the locked
 *    source of tools/sand-relay, with images/relay and its supervisor), built one time for each version and content
 *    of those files. Both are checked before the first change in Azure
 *    (scripts/images.ts).
 * 8. The service. With `--docker-relay` (or "dockerRelay": true; needs `--sandbox-group`), also the relay of the
 *    Docker tunnel (infra/relay.bicep, docs/docker-design.md "Slice 3 of the relay: built"): a VNet
 *    (`--relay-address-space`, default 10.61.0.0/16), the VNet connection of the sandbox group, the relay container
 *    group, and a role of the service on it (read, start, stop). The Key Vault secret "relay-token" is made if it is
 *    not there. The service gets SAND_DOCKER_TUNNEL=relay; the relay starts on use and stops at the last grant.
 *
 * With `--sandbox-group <name>`, the service makes the cloud sandboxes with its
 * own identity (see docs/control-plane.md). The group must exist, and it must
 * have the disk image (default "sand-base"; see the README).
 *
 * With `--identities <file>`, sandboxes can get an agent identity (see
 * docs/agent-identity.md). The file has the JSON of SAND_IDENTITIES. The
 * blueprints and the agent identities must exist (scripts/setup-identities.ts
 * makes them and writes the file). A deploy with no
 * `--identities` removes the setting: then no sandbox gets a token.
 *
 * With `--github-app-id <id> --github-app-key <key identifier>` (preview), an agent
 * identity with a Git policy gets installation tokens of the GitHub App (see
 * docs/git.md). The key must be in a Key Vault with Azure RBAC, as a key that
 * cannot be exported. The script gives the identity of the service the role
 * "Key Vault Crypto User" on that key only.
 *
 * With `--azure-devops-orgs <org>,<org>`, the Git proxy also serves these Azure DevOps organizations (see
 * docs/azure-devops-design.md). The script makes the federated credential of the service identity on the API
 * app registration (for the on-behalf-of flow, no secret) and shows the commands for the delegated permission
 * "Azure DevOps / user_impersonation" and its admin consent.
 *
 * With `--feeds <JSON>` (or "feeds" in the profile), the sandboxes get the package feeds of the catalog
 * (docs/package-feeds.md). The catalog names no secret value; SAND_FEEDS gets it.
 *
 * With `--git-repositories <JSON>` (or "gitRepositories" in the profile), the Git proxy permits only the repositories
 * of the list: { "read": [patterns], "write": [patterns], "outside": "ask" | "deny" } (docs/repository-approvals.md).
 * Not set: no limit, and the script writes a warning when the deployment has a Git host.
 *
 * With `--azure-devops-git-identity` (or "azureDevOpsGitIdentity": true in the profile), the deployment also makes the
 * managed identity "<prefix>-ado-git-id" and gives it to the service: the default Git credential of the agent
 * identities with a Git policy for Azure DevOps (docs/azure-devops-design.md, section 6). An Entra agent identity
 * cannot be a user of an Azure DevOps organization. The script shows the steps for the organization. Each named
 * credential of the identities file ("gitApps" with "managedIdentity") must be a managed identity in the
 * subscription; the script gives it to the service too.
 *
 * The identities file can also have named GitHub Apps ("gitApps", preview; see
 * "More than one App" in docs/git.md). The script gives the same role on the key
 * of each named App. There are no flags for them: the file has the data.
 *
 * The defaults give the lowest cost: a SQLite file in the service container
 * that Litestream keeps in Blob Storage, and a service that sleeps when there
 * are no requests. During a deploy, the old and the new revision run together.
 * A blob lease selects the one writer: the old revision syncs and releases
 * the lease, then the new revision restores the file and writes.
 *
 * The other store (docs/control-plane.md, "The two stores"): the profile field
 * `store: { "url": "https://<host>/<db>/" }`, a sqliteless database. The token
 * is never in the profile: the script reads it from SAND_DB_TOKEN and gives it
 * to the app as a secret. The app then gets SAND_DB_URL and SAND_DB_TOKEN and
 * none of the file store (no file, replica, Litestream variable or disk); the
 * storage account and its replica stay for a rollback. The PostgreSQL store
 * was removed.
 */

import { reusePatches } from "./registration-reuse.ts";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MANIFEST_FILE, OMP_FILE, OMP_RELEASE, ompReleaseUrl, toolPath } from "../src/contract/release.ts";
import { parseAgentSettings } from "../src/control/agents.ts";
import { parseKeyVaultKeyId } from "../src/control/github-app.ts";
import { AZURE_DEVOPS_RESOURCE, parseOrganizations } from "../src/control/azure-devops.ts";
import { IMAGE_VERSION, VERSION } from "../src/version.ts";
import { feedCredentialSources, parseFeedCatalog, unknownIdentityFeeds } from "../src/control/feeds.ts";
import { addFeedIdPaths, type AzureFeedIds, deploymentCallerEnvironment, feedIdGapMessages, diskImagePlan, freshLogin, stageImagePlan, gatewayKeySecrets, githubOidcLoginAvailable, gitRepositoriesWarning, parseDeploymentArgs, plannedGateways, platformStatusParameters, relayAddressSpace, relayGroupPlan, sandboxGroupIdentityKinds, storeParameters, tarExtractCall, waitForRelayProvisioningState } from "./deployment-config.ts";
import { BUILDKIT_REPOSITORY, BUILDKIT_TAG } from "../src/docker-broker/builder.ts";
import { buildkitMirror, checkoutRelayImageTag, checkoutServiceImageTag, copyBuildkitImage, CONTROL_DOCKERFILE, CONTROL_REPOSITORY, localBuildPush, missingImageMessage, RELAY_REPOSITORY, writeRelayContext } from "./images.ts";

// Read the profile before applying flags. Neither parsing nor validation changes Azure.
const configPath = parseArgs({ options: { config: { type: "string" } }, strict: false, allowPositionals: true }).values.config;
const { values, reuse, budget, notes, storeUrl, storeUrlFromEnv } = parseDeploymentArgs(
  process.argv.slice(2),
  typeof configPath === "string" ? await Bun.file(configPath).text() : undefined,
  new Date(),
  process.env,
);
for (const note of notes) console.warn(`note: ${note}`);
const gitListWarning = gitRepositoriesWarning(values);
if (gitListWarning) console.warn(`warning: ${gitListWarning}`);
// The store (profile field store.url): read the token before a change in Azure. None for the file store.
let store: ReturnType<typeof storeParameters>;
try {
  store = storeParameters(storeUrl, process.env);
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
// A URL from SAND_STORE_URL (a secret) is not printed.
if (storeUrl) console.log(`store: the sqliteless database ${storeUrlFromEnv ? "of SAND_STORE_URL" : storeUrl} (the token is a secret of the app)`);
const subscription = required("subscription");
const githubAppId = values["github-app-id"]!;
let githubAppKey = values["github-app-key"]!;
if (Boolean(githubAppId) !== Boolean(githubAppKey) || (githubAppId && !values["github-client-id"])) {
  console.error("give --github-app-id and --github-app-key together, with --github-client-id of the same App");
  process.exit(2);
}
if (githubAppKey) githubAppKey = parseKeyVaultKeyId(githubAppKey);
// Checked before a change in Azure. The service reads the same list (SAND_AZURE_DEVOPS_ORGS).
const azureDevOpsOrgs = values["azure-devops-orgs"] ? parseOrganizations(values["azure-devops-orgs"]).join(",") : "";
// Read the identities before a change in Azure: a file that is not valid stops the script here.
const identitySettings = values.identities ? parseAgentSettings(await Bun.file(values.identities).text()) : undefined;
// The feed catalog (docs/package-feeds.md): not valid, or a name in identities[].feeds that it does not have, stops the
// script here, as it would stop the service.
const feedCatalog = parseFeedCatalog(values.feeds);
const unknownFeedNames = unknownIdentityFeeds(feedCatalog, identitySettings?.identities ?? []);
if (unknownFeedNames.length > 0) {
  console.error(`the identities file names feeds that "feeds" does not have: ${unknownFeedNames.join(", ")}`);
  process.exit(2);
}
/** The keys of the GitHub Apps: the default App and each named App of the identities file. */
const githubAppKeys: { app: string; keyId: string }[] = [
  ...(githubAppKey ? [{ app: "the default App", keyId: githubAppKey }] : []),
  ...Object.entries(identitySettings?.gitApps ?? {}).flatMap(([name, item]) => ("key" in item ? [{ app: `the App "${name}"`, keyId: item.key }] : [])),
];
/** The named Azure DevOps credentials of the identities file: managed identities, by client ID. */
const gitIdentityClientIds = Object.values(identitySettings?.gitApps ?? {}).flatMap((item) => ("managedIdentity" in item ? [item.managedIdentity] : []));
if (Object.values(identitySettings?.gitApps ?? {}).some((item) => "key" in item) && !values["github-client-id"]) {
  console.warn('the identities file has GitHub Apps in "gitApps", but there is no --github-client-id: the service then has no Git proxy for GitHub');
}
const azureDevOpsGitIdentity = Boolean(values["azure-devops-git-identity"]);
const feedsIdentity = Boolean(values["feeds-identity"]);
const feedSources = feedCredentialSources(feedCatalog);
if ((azureDevOpsGitIdentity || gitIdentityClientIds.length) && !azureDevOpsOrgs) {
  console.error("--azure-devops-git-identity and managed identities in \"gitApps\" need --azure-devops-orgs");
  process.exit(2);
}
const group = required("resource-group");
const registry = required("registry");
const prefix = values.prefix!;
const dockerRelay = Boolean(values["docker-relay"]);
const buildkitMirrorOn = Boolean(values["buildkit-mirror"]);
if (dockerRelay && !values["sandbox-group"]) {
  console.error("--docker-relay needs --sandbox-group: the relay is for the sandboxes of the group");
  process.exit(2);
}
const relaySpace = relayAddressSpace(values["relay-address-space"]!);

/** The Azure CLI. Its client ID is the same in each tenant. It is a second token source for the `sand` CLI. */
const AZURE_CLI_CLIENT_ID = "04b07795-8ddb-461a-bbee-02f9e1bf7b46";
/** The API of Azure Container Apps Sandboxes. Its client ID is the same in each tenant. */
const SANDBOX_API_CLIENT_ID = "09038876-718e-488e-afe0-d9b02234cf6b";
const SANDBOX_API_SCOPE = "AzureDevCompute.Management.ReadWrite.All";
const SCOPE = "sand.use";
/** The built-in role "Container Apps SandboxGroup Data Owner": make, use, and delete the sandboxes of a group. */
const SANDBOX_DATA_ROLE = "c24cf47c-5077-412d-a19c-45202126392c";
/** The built-in role "Key Vault Crypto User": sign with a key. It cannot read the private part of a key that cannot be exported. */
const KEY_VAULT_CRYPTO_USER_ROLE = "12338af0-0e69-4776-bea7-57ae8d297424";

function required(name: "subscription" | "resource-group" | "registry"): string {
  const value = values[name];
  if (!value) {
    console.error(`give --${name}`);
    process.exit(2);
  }
  return value;
}

/** Run the Azure CLI. The output does not go to the screen, because it can contain secrets. */
async function az(args: string[], options: { allowFailure?: boolean; input?: string } = {}): Promise<string> {
  const command = process.platform === "win32" ? ["cmd", "/c", "az", ...args] : ["az", ...args];
  const child = Bun.spawn(command, {
    stdin: options.input === undefined ? "ignore" : new Response(options.input),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0 && !options.allowFailure) {
    throw new Error(`az ${args.slice(0, 3).join(" ")} failed:\n${err.trim()}`);
  }
  return code === 0 ? out.trim() : "";
}

const step = (text: string) => console.log(`\n== ${text}`);

/**
 * In GitHub Actions with an OIDC login (azure/login; the workflow gives SAND_LOGIN_CLIENT_ID and SAND_LOGIN_TENANT_ID): a new login with a new federated assertion, as azure/login does.
 * The assertion lives about 5 minutes (AADSTS700024), so after a long step (the upload of the release, a disk image:
 * 10 to 25 minutes) the Azure CLI cannot get a token for a resource that it has no cached token for. Elsewhere (a
 * person's computer) nothing happens. A failure is a warning: the cached tokens can still serve. Nothing is printed of
 * the token or the IDs. True when the new login worked. Call it through ensureFreshLogin.
 */
async function githubRelogin(): Promise<boolean> {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const request = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  const clientId = process.env.SAND_LOGIN_CLIENT_ID;
  const tenant = process.env.SAND_LOGIN_TENANT_ID;
  if (!url || !request || !clientId || !tenant) return false;
  try {
    const answer = await fetch(`${url}&audience=${encodeURIComponent("api://AzureADTokenExchange")}`, { headers: { authorization: `Bearer ${request}` } });
    if (!answer.ok) throw new Error(`the GitHub token request gave HTTP ${answer.status}`);
    const assertion = ((await answer.json()) as { value?: string }).value;
    if (!assertion) throw new Error("the GitHub token request gave no token");
    await az(["login", "--service-principal", "--username", clientId, "--tenant", tenant, "--federated-token", assertion, "-o", "none"]);
    await az(["account", "set", "--subscription", subscription, "-o", "none"]);
    console.log("a new Azure login of the workflow (the federated assertion lives about 5 minutes)");
    return true;
  } catch (error) {
    // The message of az names no secret (az() keeps only its stderr); it is shortened all the same.
    console.warn(`warning: the new Azure login failed (${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 300)}); later az calls use the cached tokens`);
    return false;
  }
}

/**
 * Before each Azure step that can come after a long step: in GitHub Actions a new login when the last one is about 4
 * minutes old or older (or there was none of this script yet); else nothing. Outside GitHub Actions a no-op.
 */
const ensureFreshLogin = freshLogin({ enabled: githubOidcLoginAvailable(process.env), relogin: githubRelogin });

async function graphPatch(objectId: string, body: unknown): Promise<void> {
  const file = `${process.env.TEMP ?? "/tmp"}/sand-graph-${crypto.randomUUID()}.json`;
  await Bun.write(file, JSON.stringify(body));
  try {
    await az([
      "rest", "--method", "PATCH",
      "--url", `https://graph.microsoft.com/v1.0/applications/${objectId}`,
      "--headers", "Content-Type=application/json",
      "--body", `@${file}`,
    ]);
  } finally {
    await Bun.file(file).delete();
  }
}

type App = {
  appId: string;
  displayName: string;
  id: string;
  signInAudience?: string;
  appRoles?: { id: string; allowedMemberTypes: string[]; description: string; displayName: string; isEnabled: boolean; value: string }[];
  api?: {
    requestedAccessTokenVersion?: number | null;
    oauth2PermissionScopes?: { id: string; value: string; isEnabled?: boolean }[];
    preAuthorizedApplications?: { appId: string; delegatedPermissionIds: string[] }[];
  };
  isFallbackPublicClient?: boolean | null;
  publicClient?: { redirectUris?: string[] };
  requiredResourceAccess?: { resourceAppId: string; resourceAccess: { id: string; type: string }[] }[];
};

async function ensureApp(name: string): Promise<App> {
  const find = async () =>
    // `--display-name` matches the start of the name: take the app with this exact name.
    (JSON.parse(await az(["ad", "app", "list", "--display-name", name, "-o", "json"])) as App[]).find((app) => app.displayName === name);
  let app = await find();
  if (!app) {
    await az(["ad", "app", "create", "--display-name", name, "--sign-in-audience", "AzureADMyOrg", "-o", "none"]);
    app = (await find())!;
    console.log(`made the app registration "${name}"`);
  }
  return app;
}

/** The app roles that sand's API registration must have: services (docs/service-callers.md) and agent hosts (docs/agent-host.md). */
const SAND_APP_ROLES = [
  {
    value: "Sand.Service",
    description: "Allows a service to call Sand with an app-only token for a person who granted it.",
    displayName: "Sand service",
  },
  {
    value: "Sand.AgentHost",
    description: "Allows an agent host (Agent Plane) to own sandboxes and sessions for the agent identities in its list.",
    displayName: "Sand agent host",
  },
];

/**
 * Preserve every existing role; add Sand.Service and Sand.AgentHost when they are not there. A role that exists (also
 * one made outside this script) keeps its ID. Only for the registration that this script makes (not a reused one).
 */
function sandServiceAppRoles(roles: App["appRoles"] = []): NonNullable<App["appRoles"]> {
  const out = roles.map(({ id, allowedMemberTypes, description, displayName, isEnabled, value }) => ({
    id, allowedMemberTypes, description, displayName, isEnabled, value,
  }));
  for (const wanted of SAND_APP_ROLES) {
    const existing = out.find((role) => role.value === wanted.value);
    if (existing) {
      if (!existing.isEnabled || !existing.allowedMemberTypes.includes("Application")) {
        throw new Error(`the ${wanted.value} app role must be enabled and allow the "Application" member type`);
      }
      continue;
    }
    out.push({ id: crypto.randomUUID(), allowedMemberTypes: ["Application"], isEnabled: true, ...wanted });
  }
  return out;
}

/**
 * The application of the `sand` CLI: a public client with no secret.
 * An engineer signs in to it with "sand signin". It has the permission to call the control plane
 * and the sandbox API as the engineer.
 */
async function cliRegistration(apiClientId: string, scopeId: string): Promise<{ appId: string; objectId: string }> {
  const app = await ensureApp(`${values["app-name"]!}-cli`);
  const access = [{ resourceAppId: apiClientId, resourceAccess: [{ id: scopeId, type: "Scope" }] }];
  // A tenant has the service principal of the sandbox API only after this step.
  // Without it, an application of the tenant cannot get the permission.
  const query = `oauth2PermissionScopes[?value=='${SANDBOX_API_SCOPE}'].id | [0]`;
  const sandboxScopeId =
    (await az(["ad", "sp", "show", "--id", SANDBOX_API_CLIENT_ID, "--query", query, "-o", "tsv"], { allowFailure: true })) ||
    (await az(["ad", "sp", "create", "--id", SANDBOX_API_CLIENT_ID, "--query", query, "-o", "tsv"], { allowFailure: true }));
  if (sandboxScopeId) {
    access.push({ resourceAppId: SANDBOX_API_CLIENT_ID, resourceAccess: [{ id: sandboxScopeId, type: "Scope" }] });
  } else {
    console.log("the tenant cannot get the sandbox API; the azure backend then needs the Azure CLI or a token variable");
  }
  await graphPatch(app.id, {
    isFallbackPublicClient: true,
    publicClient: { redirectUris: ["http://localhost"] },
    requiredResourceAccess: access,
  });
  if (!(await az(["ad", "sp", "show", "--id", app.appId, "--query", "id", "-o", "tsv"], { allowFailure: true }))) {
    await az(["ad", "sp", "create", "--id", app.appId, "-o", "none"]);
  }
  return { appId: app.appId, objectId: app.id };
}

/**
 * The web app signs in with the application of the CLI. It needs two SPA redirect addresses: the address of the
 * service with "/" (now a redirect to "/app/") and with "/app/" (the web app). The step keeps all other addresses.
 */
async function webRedirect(objectId: string, url: string): Promise<void> {
  const query = "spa.redirectUris";
  const now = JSON.parse((await az(["ad", "app", "show", "--id", objectId, "--query", query, "-o", "json"])) || "[]") as string[];
  const missing = [`${url}/`, `${url}/app/`].filter((address) => !now.includes(address));
  if (missing.length === 0) return;
  await graphPatch(objectId, { spa: { redirectUris: [...now, ...missing] } });
  for (const address of missing) console.log(`added the redirect address ${address}`);
}

/** Reuse explicitly identified registrations. Never create registrations or replace their API settings. */
async function existingRegistration(): Promise<{ clientId: string; cliClientId: string; cliObjectId: string }> {
  const clientId = values["entra-api-client-id"]!;
  const cliClientId = values["entra-cli-client-id"]!;
  const app = JSON.parse(await az(["ad", "app", "show", "--id", clientId, "-o", "json"])) as App;
  const client = clientId === cliClientId ? app : JSON.parse(await az(["ad", "app", "show", "--id", cliClientId, "-o", "json"])) as App;
  if (app.signInAudience !== "AzureADMyOrg" || client.signInAudience !== "AzureADMyOrg") {
    throw new Error("existing API and public-client registrations must be single-tenant (AzureADMyOrg)");
  }
  const scope = app.api?.oauth2PermissionScopes?.find((item) => item.value === values["entra-scope"] && item.isEnabled);
  if (!scope) throw new Error(`existing API must expose the enabled scope ${values["entra-scope"]}`);
  // Check both service principals before any mutation. The reuse path never creates one.
  for (const id of new Set([clientId, cliClientId])) {
    const principal = JSON.parse(await az(["ad", "sp", "show", "--id", id, "-o", "json"])) as { accountEnabled?: boolean };
    if (!principal.accountEnabled) throw new Error(`existing service principal ${id} must be enabled`);
  }
  // A reused registration can belong to a different team: no change of its app roles, and a patch only for a missing value.
  const serviceRole = (values.services ? (JSON.parse(values.services) as { modes: string[] }[]) : []).some((item) => item.modes.includes("app"));
  const patches = reusePatches(app, client, { api: clientId, cli: cliClientId }, scope.id, serviceRole);
  if (patches.client) {
    await graphPatch(client.id, patches.client);
    console.log(`changed the public client ${cliClientId}: ${Object.keys(patches.client).join(", ")}`);
  }
  if (patches.api) {
    await graphPatch(app.id, patches.api);
    console.log(`changed the pre-authorized applications of the API ${clientId}`);
  }
  if (!patches.client && !patches.api) console.log("the reused registrations have all the values; no change");
  return { clientId, cliClientId, cliObjectId: client.id };
}

async function appRegistration(): Promise<{ clientId: string; cliClientId: string; cliObjectId: string }> {
  const app = await ensureApp(values["app-name"]!);
  const scopeId = app.api?.oauth2PermissionScopes?.find((scope) => scope.value === SCOPE)?.id ?? crypto.randomUUID();
  const scope = {
    id: scopeId,
    value: SCOPE,
    type: "User",
    isEnabled: true,
    adminConsentDisplayName: "Use sand",
    adminConsentDescription: "Lets the sand CLI use the sand control plane as the signed-in user.",
    userConsentDisplayName: "Use sand",
    userConsentDescription: "Lets the sand CLI use the sand control plane in your name.",
  };
  // The scope must be there before an application can be pre-authorized for it.
  const appRoles = sandServiceAppRoles(app.appRoles);
  await graphPatch(app.id, {
    identifierUris: [`api://${app.appId}`],
    appRoles,
    api: { requestedAccessTokenVersion: 2, oauth2PermissionScopes: [scope] },
  });
  await graphPatch(app.id, {
    api: {
      requestedAccessTokenVersion: 2,
      oauth2PermissionScopes: [scope],
      preAuthorizedApplications: [{ appId: AZURE_CLI_CLIENT_ID, delegatedPermissionIds: [scopeId] }],
    },
  });
  const { appId: cliClientId, objectId: cliObjectId } = await cliRegistration(app.appId, scopeId);
  // Pre-authorized: the engineer gets no approval page for the control plane.
  await graphPatch(app.id, {
    api: {
      requestedAccessTokenVersion: 2,
      oauth2PermissionScopes: [scope],
      preAuthorizedApplications: [AZURE_CLI_CLIENT_ID, cliClientId].map((appId) => ({ appId, delegatedPermissionIds: [scopeId] })),
    },
  });
  if (!(await az(["ad", "sp", "show", "--id", app.appId, "--query", "id", "-o", "tsv"], { allowFailure: true }))) {
    await az(["ad", "sp", "create", "--id", app.appId, "-o", "none"]);
  }
  return { clientId: app.appId, cliClientId, cliObjectId };
}

async function deployment(parameters: Record<string, string | boolean | number | object>): Promise<Record<string, { value: string }>> {
  // The parameters go through a file, not through arguments: one of them is a password.
  const file = `${process.env.TEMP ?? "/tmp"}/sand-parameters-${crypto.randomUUID()}.json`;
  await Bun.write(
    file,
    JSON.stringify({
      $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
      contentVersion: "1.0.0.0",
      parameters: Object.fromEntries(Object.entries(parameters).map(([name, value]) => [name, { value }])),
    }),
  );
  try {
    const out = await az([
      "deployment", "group", "create",
      "--subscription", subscription, "--resource-group", group,
      "--name", `${prefix}-control`,
      "--template-file", `${import.meta.dir}/../infra/control.bicep`,
      "--query", "properties.outputs", "-o", "json",
      "--parameters", `@${file}`,
    ]);
    return JSON.parse(out);
  } finally {
    await Bun.file(file).delete();
  }
}

/** Find or make the `sand` programs of this version. The answer is the folder that has them. */
async function releaseFolder(): Promise<string> {
  const root = join(import.meta.dir, "..");
  if (values["release-dir"]) return values["release-dir"];
  const folder = join(root, "dist", "release", VERSION);
  const gh = process.platform === "win32" ? ["cmd", "/c", "gh"] : ["gh"];
  const download = Bun.spawn([...gh, "release", "download", `v${VERSION}`, "--dir", folder, "--clobber"], {
    cwd: root,
    stdout: "ignore",
    stderr: "ignore",
  });
  if ((await download.exited.catch(() => 1)) === 0 && existsSync(join(folder, MANIFEST_FILE))) {
    console.log(`the programs are from the GitHub Release v${VERSION}`);
    return folder;
  }
  console.log(`there is no GitHub Release v${VERSION}: this computer builds the programs`);
  const build = Bun.spawn(["bun", join(root, "scripts", "build-release.ts"), "--out", folder], { cwd: root, stdout: "ignore", stderr: "inherit" });
  if ((await build.exited) !== 0) throw new Error("the build of the sand programs failed");
  return folder;
}

/** Copy the `sand` programs of this version to the release container. The service gives them to "sand update". */
async function uploadRelease(account: string, container: string): Promise<void> {
  const folder = await releaseFolder();
  if (!existsSync(join(folder, MANIFEST_FILE))) throw new Error(`the folder ${folder} has no ${MANIFEST_FILE}`);
  const upload = [
    "storage", "blob", "upload-batch", "--subscription", subscription, "--auth-mode", "login", "--account-name", account,
    "--destination", container, "--destination-path", VERSION, "--source", folder, "--overwrite", "--no-progress", "-o", "none",
  ];
  // The role of the deployer on a new storage account can need some minutes before it works.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await az(upload, { allowFailure: true });
    if (await blobExists(account, container)) {
      console.log(`sand ${VERSION}: the programs are in the container "${container}" of ${account}`);
      return;
    }
    await Bun.sleep(15_000);
  }
  throw new Error(`cannot upload the sand programs to the storage account ${account}`);
}

/**
 * Put the vetted tools of this version (the pinned OMP, `OMP_RELEASE`) in the tool store, one time for each version.
 * A version that is there already stays: later deploys do not download or upload it again.
 */
async function uploadTools(account: string, container: string): Promise<void> {
  const name = `${toolPath("omp", OMP_RELEASE.version)}/${OMP_FILE}`;
  if (await blobExists(account, container, name)) {
    console.log(`OMP ${OMP_RELEASE.version} is in the tool store`);
    return;
  }
  const response = await fetch(ompReleaseUrl(OMP_RELEASE.version));
  if (!response.ok) throw new Error(`the download of OMP ${OMP_RELEASE.version} failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sum = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (sum !== OMP_RELEASE.sha256) {
    throw new Error(`OMP ${OMP_RELEASE.version}: the SHA-256 is ${sum}, not the pin ${OMP_RELEASE.sha256} (OMP_RELEASE)`);
  }
  const folder = mkdtempSync(join(tmpdir(), "sand-tool-"));
  try {
    const file = join(folder, OMP_FILE);
    await Bun.write(file, bytes);
    await az([
      "storage", "blob", "upload", "--subscription", subscription, "--auth-mode", "login", "--account-name", account,
      "--container-name", container, "--name", name, "--file", file, "--no-progress", "-o", "none",
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  console.log(`OMP ${OMP_RELEASE.version}: checked and put in the tool store (${name})`);
}

async function blobExists(account: string, container: string, name = `${VERSION}/${MANIFEST_FILE}`): Promise<boolean> {
  const answer = await az(
    [
      "storage", "blob", "exists", "--subscription", subscription, "--auth-mode", "login", "--account-name", account,
      "--container-name", container, "--name", name, "--query", "exists", "-o", "tsv",
    ],
    { allowFailure: true },
  );
  return answer === "true";
}

/**
 * Make the identity of the service a credential of each blueprint. Thus the
 * service gets tokens for the agent identities, and it holds no secret.
 * The answer is the text for SAND_IDENTITIES.
 */
async function blueprintCredentials(file: string, tenant: string, principalId: string): Promise<string> {
  const settings = parseAgentSettings(await Bun.file(file).text());
  for (const [name, appId] of Object.entries(settings.blueprints)) {
    await trustServiceIdentity(appId, `the blueprint "${name}"`, tenant, principalId);
  }
  return JSON.stringify(settings);
}

/** Make the identity of the service a federated credential of an app registration. Thus the service holds no secret of it. */
async function trustServiceIdentity(appId: string, label: string, tenant: string, principalId: string, name = `${prefix}-control`): Promise<void> {
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  // The address has the object ID: "cmd" on Windows does not accept the parentheses of "applications(appId=...)".
  const objectId = await az([
    "rest", "--method", "GET", "--url", "https://graph.microsoft.com/v1.0/applications",
    "--url-parameters", `$filter=appId eq '${appId}'`, "$select=id", "--query", "value[0].id", "-o", "tsv",
  ]);
  if (!objectId) throw new Error(`the tenant has no ${label} (${appId})`);
  const url = `https://graph.microsoft.com/v1.0/applications/${objectId}/federatedIdentityCredentials`;
  const now = JSON.parse(await az(["rest", "--method", "GET", "--url", url, "-o", "json"])) as {
    value: { issuer: string; subject: string }[];
  };
  if (now.value.some((item) => item.issuer === issuer && item.subject === principalId)) {
    console.log(`${label} trusts the identity of the service`);
    return;
  }
  const body = `${process.env.TEMP ?? "/tmp"}/sand-credential-${crypto.randomUUID()}.json`;
  await Bun.write(body, JSON.stringify({ name, issuer, subject: principalId, audiences: ["api://AzureADTokenExchange"] }));
  try {
    await az(["rest", "--method", "POST", "--url", url, "--headers", "Content-Type=application/json", "--body", `@${body}`, "-o", "none"]);
  } finally {
    await Bun.file(body).delete();
  }
  console.log(`${label} now trusts the identity of the service`);
}

/**
 * Azure DevOps: the API app gets the federated credential of the service identity (the on-behalf-of flow), and
 * the script shows the commands for the delegated permission of the API app and the CLI app (the device code
 * fallback). An admin consent needs an administrator of the tenant, thus the script does not do it.
 */
async function azureDevOpsAccess(tenant: string, principalId: string): Promise<void> {
  await trustServiceIdentity(clientId, "the API app registration", tenant, principalId);
  const scopeId = await az([
    "ad", "sp", "show", "--id", AZURE_DEVOPS_RESOURCE,
    "--query", "oauth2PermissionScopes[?value=='user_impersonation'].id | [0]", "-o", "tsv",
  ]).catch(() => "");
  const permission = scopeId || "<the ID of the scope user_impersonation of Azure DevOps>";
  console.log("An administrator of the tenant gives the delegated permission \"Azure DevOps / user_impersonation\" one time:");
  for (const app of new Set([clientId, cliClientId])) {
    console.log(`  az ad app permission add --id ${app} --api ${AZURE_DEVOPS_RESOURCE} --api-permissions ${permission}=Scope`);
    console.log(`  az ad app permission admin-consent --id ${app}`);
  }
}

/**
 * The feed catalog with the ID form of each Azure Artifacts feed in `paths` (docs/package-feeds.md, section 5.1). The
 * script reads the IDs with the Azure DevOps token of the person who deploys; it changes nothing in Azure DevOps. A
 * read that fails (in GitHub Actions it fails by design: the workflow identity is not in Azure DevOps) leaves the feed
 * as it is: a feed with an ID path in the profile is fine; a feed with none gets a warning with the path to add (a NuGet
 * restore fails on the ID paths without it). No token is printed.
 */
async function feedsWithIds(text: string): Promise<string> {
  if (![...parseFeedCatalog(text).values()].some((entry) => !entry.public && entry.host === "pkgs.dev.azure.com")) return text;
  step("Package feeds: the IDs of the Azure Artifacts feeds");
  let token: string | null = null;
  let tokenError = "";
  try {
    token = await az(["account", "get-access-token", "--resource", AZURE_DEVOPS_RESOURCE, "--query", "accessToken", "-o", "tsv"]);
  } catch (error) {
    // The error of az is its stderr (no token): one line.
    tokenError = `no Azure DevOps token: ${(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim()}`;
  }
  const { text: out, added, unread } = await addFeedIdPaths(text, async (url) => {
    if (token === null) throw new Error(tokenError);
    const answer = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual" });
    if (!answer.ok) throw new Error(`${new URL(url).pathname} gave HTTP ${answer.status}`);
    return (await answer.json()) as AzureFeedIds;
  });
  for (const line of added) console.log(`  ${line}`);
  for (const message of feedIdGapMessages(unread)) {
    if (message.level === "warn") console.warn(message.text);
    else console.log(`  ${message.text}`);
  }
  return out;
}

/**
 * The Key Vault secrets of the feed catalog must be in the Key Vault of the deployment. The service reads them with its
 * identity, which has "Key Vault Secrets User" on the vault; no other role is needed. The script reads no value.
 */
async function checkFeedSecrets(vault: string): Promise<void> {
  if (feedSources.secrets.length === 0) return;
  step("Package feeds: the Key Vault secrets");
  const missing: string[] = [];
  for (const name of feedSources.secrets) {
    const id = await az(["keyvault", "secret", "show", "--vault-name", vault, "--name", name, "--query", "id", "-o", "tsv"], { allowFailure: true });
    if (id) console.log(`  ${name}: present`);
    else missing.push(name);
  }
  if (missing.length > 0) {
    console.error(`The feed catalog names Key Vault secrets that the vault ${vault} does not have: ${missing.join(", ")}. Put each one in, then run the deploy again:`);
    for (const name of missing) console.error(`  az keyvault secret set --vault-name ${vault} --name ${name} --file <a file with the read token>`);
    process.exit(2);
  }
}

/** The steps in Azure DevOps for "<prefix>-feeds-id". The script makes no change in Azure DevOps. */
function feedsIdentitySteps(clientId: string, principalId: string): void {
  console.log(`
The managed identity ${prefix}-feeds-id (client ID ${clientId}, object ID ${principalId}) is the credential of the feeds
for agent work. Name it in the catalog: "credential": { "agent": { "managedIdentity": "${clientId}" } }. An administrator
of the Azure DevOps organization adds it as a user with the access level Stakeholder, then, for each feed, gives it
the feed role Reader (Feed settings > Permissions), and for a feed in a project also the project group Readers.`);
}

/** The resource IDs of the named Azure DevOps credentials (managed identities) in the subscription, by client ID. */
async function gitIdentityResourceIds(): Promise<string[]> {
  return identityResourceIds(gitIdentityClientIds, '"gitApps"');
}

/** The resource IDs of user-assigned managed identities in the subscription, by client ID. */
async function identityResourceIds(clientIds: string[], source: string): Promise<string[]> {
  const ids: string[] = [];
  for (const clientId of clientIds) {
    const id = await az(["identity", "list", "--subscription", subscription, "--query", `[?clientId=='${clientId}'].id | [0]`, "-o", "tsv"]);
    if (!id) throw new Error(`${source} names the managed identity ${clientId}, but the subscription has no user-assigned managed identity with that client ID`);
    ids.push(id);
  }
  return ids;
}

/** The steps in Azure DevOps for the Git credential of the agent identities. The script makes no change in Azure DevOps. */
function azureDevOpsGitSteps(principalId: string): void {
  console.log(`
The managed identity ${prefix}-ado-git-id (object ID ${principalId}) is the Git credential of the agent identities for Azure DevOps.`);
  console.log("An administrator of each organization adds it one time (docs/azure-devops-design.md, section 6):");
  console.log("  1. Organization settings > Users > Add users: the managed identity, access level Basic.");
  console.log("  2. In each project: a group (for example sand-git-agents) with the repository permissions Read, Contribute and Create branch.");
  console.log("     Put the managed identity in it. This access is the outer limit of the Git policies.");
  console.log('  3. In the security of the project: give the group "View project-level information". A new group does not have it,');
  console.log("     and without it Azure DevOps refuses each clone with TF401019.");
}

/** Make a secret only if it is not there. A new seal key would make all stored logins useless. */
async function ensureSecret(vault: string, name: string, make: () => string): Promise<void> {
  const show = ["keyvault", "secret", "show", "--vault-name", vault, "--name", name, "--query", "id", "-o", "tsv"];
  // The role of the deployer on a new Key Vault can need some minutes before it works.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await az(show, { allowFailure: true })) return;
    const file = `${process.env.TEMP ?? "/tmp"}/sand-secret-${crypto.randomUUID()}`;
    await Bun.write(file, make());
    try {
      const made = await az(
        ["keyvault", "secret", "set", "--vault-name", vault, "--name", name, "--file", file, "--query", "id", "-o", "tsv"],
        { allowFailure: true },
      );
      if (made) {
        console.log(`made the secret "${name}"`);
        return;
      }
    } finally {
      await Bun.file(file).delete();
    }
    await Bun.sleep(15_000);
  }
  throw new Error(`cannot write the secret "${name}" to the Key Vault ${vault}`);
}

const random = (bytes: number, encoding: "base64" | "hex") =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString(encoding);

/**
 * The object ID and the principal type of the sign-in of the Azure CLI. The base resources give it roles.
 * A service principal reads its object ID from its own token ("oid"): `az ad signed-in-user show` works only for a
 * person, and `az ad sp show` needs a Graph permission.
 */
async function deployer(): Promise<{ id: string; type: "User" | "ServicePrincipal" }> {
  const kind = await az(["account", "show", "--subscription", subscription, "--query", "user.type", "-o", "tsv"]);
  if (kind !== "servicePrincipal") {
    return { id: await az(["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"]), type: "User" };
  }
  const token = await az(["account", "get-access-token", "--subscription", subscription, "--query", "accessToken", "-o", "tsv"]);
  const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { oid?: string };
  if (!claims.oid) throw new Error("the token of the service principal has no oid claim");
  return { id: claims.oid, type: "ServicePrincipal" };
}

const sandboxGroup = values["sandbox-group"]!;
const sandboxResourceGroup = values["sandbox-resource-group"] ?? group;
const sandboxGroupScope = `/subscriptions/${subscription}/resourceGroups/${sandboxResourceGroup}/providers/Microsoft.App/sandboxGroups/${sandboxGroup}`;
/** The region of the sandbox group for `aca` (sandboxGroupRegion), read one time. */
let acaRegion: string | undefined;
const tag = (await Bun.$`git -C ${import.meta.dir}/.. rev-parse --short HEAD`.text()).trim();

/** The deployer gets the data role on the sandbox group: the disk images are data of the group. */
async function diskDataRole(objectId: string, type: string): Promise<void> {
  // A service principal of a workflow has no data role from Owner. The new role can need some minutes (newestDisk).
  await az([
    "role", "assignment", "create", "--subscription", subscription,
    "--assignee-object-id", objectId, "--assignee-principal-type", type,
    "--role", SANDBOX_DATA_ROLE, "--scope", sandboxGroupScope, "-o", "none",
  ]);
}

/**
 * A new disk image of this checkout under the name, built by the platform from the source (no registry, no pull, so the
 * sandbox group needs no identity), with the labels `sand.recipe` and `sand.version`. A fresh login first.
 */
async function buildDisk(name: string): Promise<void> {
  await ensureFreshLogin();
  const context = await baseImageContext();
  try {
    await aca(
      [
        "sandboxgroup", "disk", "create", "--group", sandboxGroup, "--name", name, "--source", ".",
        "--label", `sand.recipe=${IMAGE_VERSION}`, "--label", `sand.version=${VERSION}-${tag}`, "-o", "json",
      ],
      context,
    );
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
  console.log(`disk image "${name}": built from ${tag} (recipe ${IMAGE_VERSION})`);
}

// --stage-image: only a disk image under a test name (stageImagePlan). Before the first other step, so it changes
// nothing else in Azure: no registration, no base resources, no release, no service, no settings.
let stage: ReturnType<typeof stageImagePlan>;
try {
  stage = stageImagePlan(values);
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}
if (stage) {
  for (const note of stage.notes) console.log(`note: ${note}`);
  step(`Staged disk image "${stage.name}"`);
  await ensureFreshLogin();
  const who = await deployer();
  await diskDataRole(who.id, who.type);
  // The list waits for the new role and shows what the name had before. A failure stops here: the create would fail too.
  const before = await newestDisk(stage.name, true);
  console.log(`disk image "${stage.name}": ${before ? `the newest has the recipe ${before.labels?.["sand.recipe"] ?? "(no label)"}` : "none yet"}; making a new one (recipe ${IMAGE_VERSION})`);
  await buildDisk(stage.name);
  await ensureFreshLogin();
  await groupIdentityCheck();
  console.log(`
The disk image "${stage.name}" is staged. The service still gives new sandboxes "${values["sandbox-image"]}".`);
  console.log(`Test it: sand new <name> --backend azure --image ${stage.name} (its Docker host gets the same disk image).`);
  console.log("Then deploy with no --stage-image (and --base-image-if-needed) to make the default disk image for everyone.");
  process.exit(0);
}

step("Entra app registration");
const tenantId = await az(["account", "show", "--subscription", subscription, "--query", "tenantId", "-o", "tsv"]);
const skipEntra = Boolean(values["skip-entra"]);
if (skipEntra) console.log("--skip-entra: no check or change of the registrations");
const { clientId, cliClientId, cliObjectId } = skipEntra
  ? { clientId: values["entra-api-client-id"]!, cliClientId: values["entra-cli-client-id"]!, cliObjectId: "" }
  : await (reuse ? existingRegistration() : appRegistration());
const callerSettings = deploymentCallerEnvironment(values, cliClientId, cliClientId);
console.log(`client ID: ${clientId}`);
console.log(`client ID of the CLI: ${cliClientId}`);
if (values["apps-only"]) {
  console.log(JSON.stringify({ control: { tenantId, clientId }, entra: { clientId: cliClientId, tenantId } }, null, 2));
  process.exit(0);
}

// The tag of the service image (platform ADR 0008): the version when the checkout is the release tag v<version>,
// else the commit (a deploy of a branch from a computer).
const imageTag = await checkoutServiceImageTag();

/**
 * True when `<repository>:<tag>` is in the registry (GitHub Container Registry). A failure to read (no access, no
 * registry) stops the deploy: a missing image and a registry that cannot be read are not the same.
 */
async function imageInRegistry(repository: string, imageTag: string): Promise<boolean> {
  const name = `${registry}/${repository}:${imageTag}`;
  const child = Bun.spawn(["docker", "buildx", "imagetools", "inspect", name], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code === 0) return true;
  // A tag that is not in the registry (or a repository with no image yet) is not an error of the registry.
  if (/not found|NAME_UNKNOWN|MANIFEST_UNKNOWN|manifest unknown/i.test(err)) return false;
  throw new Error(`cannot read ${name}:\n${err.trim()}`);
}

/**
 * The image `<repository>:<tag>` in the registry: there, or (with `--build local`) built with the local docker buildx
 * and pushed. Else the deploy stops before its first change in Azure.
 */
async function ensureImage(repository: string, imageTag: string, build: () => Promise<void>): Promise<string> {
  const name = `${registry}/${repository}:${imageTag}`;
  if (await imageInRegistry(repository, imageTag)) {
    console.log(`the image ${name} is in the registry`);
    return name;
  }
  if (values.build !== "local") throw new Error(missingImageMessage(name));
  console.log(`--build local: the image ${name} is built with docker buildx and pushed`);
  await build();
  console.log(`the image ${name}: built and pushed`);
  return name;
}

step("Images");
// The mirror of the BuildKit image (a copy, by digest): the service names it by digest; a Docker host that cannot pull
// it uses the same digest from Docker Hub.
const buildkitImage = buildkitMirrorOn
  ? (await ensureImage(BUILDKIT_REPOSITORY, BUILDKIT_TAG, () => copyBuildkitImage(registry)), buildkitMirror(registry).pinned)
  : "";
const image = await ensureImage(CONTROL_REPOSITORY, imageTag, () =>
  localBuildPush({ image: `${registry}/${CONTROL_REPOSITORY}:${imageTag}`, file: CONTROL_DOCKERFILE, context: "." }),
);
const relayImage = dockerRelay
  ? await ensureImage(RELAY_REPOSITORY, checkoutRelayImageTag(), async () => {
      // sand-relay from the locked source of tools/sand-relay, with the files of images/relay (scripts/images.ts).
      const context = mkdtempSync(join(tmpdir(), "sand-relay-"));
      try {
        const relayTag = await writeRelayContext(context);
        await localBuildPush({ image: `${registry}/${RELAY_REPOSITORY}:${relayTag}`, context });
      } finally {
        rmSync(context, { recursive: true, force: true });
      }
    })
  : "";

step("Base resources");
const { id: deployerObjectId, type: deployerType } = await deployer();
const base: Record<string, string | boolean | number> = {
  prefix, deployerObjectId, deployerType, syncInterval: values["sync-interval"]!,
  allowedUsers: values["allowed-users"]!, ...budget,
  adminUsers: values["admin-users"]!,
};
if (values.location) base.location = values.location;
const baseOutputs = await deployment(base);
const vault = baseOutputs.vaultName!.value;
console.log(`Key Vault: ${vault}`);
const web = !values["no-web"];
await checkFeedSecrets(vault);

step("Secrets");
await ensureSecret(vault, "seal-key", () => random(32, "base64"));
// The key of the service for connections to sandboxes. A new key would lock the service out of all sandboxes.
if (web) await ensureSecret(vault, "link-key", () => random(32, "hex"));
// The access token of the relay of the Docker tunnel: the relay container and the service read it; nothing prints it.
if (dockerRelay) await ensureSecret(vault, "relay-token", () => random(32, "hex"));

if (sandboxGroup) {
  step("Role on the sandbox group");
  const scope = sandboxGroupScope;
  await az([
    "role", "assignment", "create", "--subscription", subscription,
    "--assignee-object-id", baseOutputs.identityPrincipalId!.value, "--assignee-principal-type", "ServicePrincipal",
    "--role", SANDBOX_DATA_ROLE, "--scope", scope, "-o", "none",
  ]);
  console.log(`the identity of the service can use the sandbox group "${sandboxGroup}"`);
}

if (!values["no-release"] && baseOutputs.storageName?.value) {
  step("Release");
  await ensureFreshLogin();
  await uploadRelease(baseOutputs.storageName.value, baseOutputs.releaseContainer!.value);
  await uploadTools(baseOutputs.storageName.value, baseOutputs.releaseContainer!.value);
  // The upload can take 10 minutes or more: the steps after it need a new login (the 0.27.0 release run).
  await ensureFreshLogin();
}

/** Give the identity of the service the role "Key Vault Crypto User" on one App key. The scope is the one key, not the vault. */
async function keyRole(app: string, keyId: string): Promise<void> {
  const key = new URL(keyId);
  const vaultName = key.hostname.split(".")[0]!;
  const keyName = key.pathname.split("/")[2]!;
  const vaultId = await az(["keyvault", "show", "--subscription", subscription, "--name", vaultName, "--query", "id", "-o", "tsv"], {
    allowFailure: true,
  });
  const assign = (scope: string) => [
    "role", "assignment", "create", "--subscription", subscription,
    "--assignee-object-id", baseOutputs.identityPrincipalId!.value, "--assignee-principal-type", "ServicePrincipal",
    "--role", KEY_VAULT_CRYPTO_USER_ROLE, "--scope", scope, "-o", "none",
  ];
  if (vaultId) {
    await az(assign(`${vaultId}/keys/${keyName}`));
    console.log(`the identity of the service can sign with the key "${keyName}" of the Key Vault ${vaultName} (${app})`);
  } else {
    // The vault is in a different subscription, or the deployer cannot read it.
    console.log(`cannot find the Key Vault ${vaultName} of ${app} in the subscription. A person with the access must run:`);
    console.log(`  az role assignment create ${assign("<resource ID of the Key Vault>/keys/" + keyName).slice(3).join(" ")}`);
  }
}

if (githubAppKeys.length) {
  step("Role on the GitHub App keys");
  const done = new Set<string>();
  for (const { app, keyId } of githubAppKeys) {
    // Two Apps can have the same key name in the same vault only if they are the same key: one role is sufficient.
    const scope = keyId.split("/").slice(0, 5).join("/");
    if (done.has(scope)) continue;
    done.add(scope);
    await keyRole(app, keyId);
  }
}

let identities = "";
if (values.identities && skipEntra) {
  // --skip-entra makes no Graph call: the blueprints must already trust the identity of the service (an earlier deploy
  // with no --skip-entra made the credentials).
  step("Agent identities");
  console.log("--skip-entra: no check of the blueprint credentials");
  identities = JSON.stringify(identitySettings);
} else if (values.identities) {
  step("Agent identities");
  identities = await blueprintCredentials(values.identities, tenantId, baseOutputs.identityPrincipalId!.value);
}

if (azureDevOpsOrgs && !skipEntra) {
  step("Azure DevOps");
  await azureDevOpsAccess(tenantId, baseOutputs.identityPrincipalId!.value);
} else if (azureDevOpsOrgs) {
  // --skip-entra makes no Graph call. A person with access to the API app makes the credential one time.
  console.log("--skip-entra: the API app registration must trust the identity of the service for Azure DevOps (one time):");
  console.log(
    `  az ad app federated-credential create --id ${clientId} --parameters ` +
      `'${JSON.stringify({ name: `${prefix}-control`, issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`, subject: baseOutputs.identityPrincipalId!.value, audiences: ["api://AzureADTokenExchange"] })}'`,
  );
}


/**
 * The region of the data plane of the sandbox group: `--sandbox-region`, else the location of the group. `aca` needs it
 * for the disk images; with no `--region` it reads `aca config`, which a computer can have and a workflow runner has not.
 */
async function sandboxGroupRegion(): Promise<string> {
  acaRegion ??= values["sandbox-region"] || (await az(["resource", "show", "--ids", sandboxGroupScope, "--query", "location", "-o", "tsv"]));
  return acaRegion.toLowerCase().replace(/\s+/g, "");
}

/** The Azure Container Apps CLI. It makes the disk images of a sandbox group. */
async function aca(args: string[], cwd?: string): Promise<string> {
  const region = await sandboxGroupRegion();
  const child = Bun.spawn(["aca", "-s", subscription, "-g", sandboxResourceGroup, "--region", region, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`aca ${args.slice(0, 3).join(" ")} failed: ${err.trim() || out.trim()}`);
  return out.trim();
}

/**
 * The build context of the disk image: the committed files of this checkout (`git archive HEAD`, so uncommitted
 * changes are not in the image) with images/base/Dockerfile at the root and the recipe in `SAND_IMAGE_VERSION`.
 * `aca sandboxgroup disk create --source` takes the Dockerfile at the root and has no build arguments.
 */
async function baseImageContext(): Promise<string> {
  const root = resolve(import.meta.dir, "..");
  if ((await Bun.$`git -C ${root} status --porcelain`.text()).trim()) {
    console.warn("warning: the checkout has uncommitted changes; the disk image has only the committed files (HEAD)");
  }
  const dir = mkdtempSync(join(tmpdir(), "sand-base-"));
  const archive = `${dir}.tar`;
  try {
    await Bun.$`git -C ${root} archive --format=tar -o ${archive} HEAD`;
    // Relative names from the temp folder: GNU tar (Git for Windows) reads "C:..." as a remote host (tarExtractCall).
    const extract = tarExtractCall(archive, dir);
    await Bun.$`${extract.args}`.cwd(extract.cwd);
  } finally {
    rmSync(archive, { force: true });
  }
  const dockerfile = readFileSync(join(dir, "images", "base", "Dockerfile"), "utf8");
  const pinned = dockerfile.replace(/^ARG SAND_IMAGE_VERSION=\d+\r?$/m, `ARG SAND_IMAGE_VERSION=${IMAGE_VERSION}`);
  if (pinned === dockerfile) throw new Error("images/base/Dockerfile has no line \"ARG SAND_IMAGE_VERSION=<n>\"");
  writeFileSync(join(dir, "Dockerfile"), pinned);
  return dir;
}

/**
 * Warn if the sandbox group has a managed identity: the platform gives each sandbox a token of it (IDENTITY_ENDPOINT).
 * The identity is a property of the ARM resource, so the Azure CLI reads it with the ARM token it already has. Not
 * `aca sandboxgroup identity show`: aca asks the Azure CLI for a token of another ARM scope, and in a workflow the
 * federated token of azure/login has expired after a new disk image, so aca answered "Not authenticated".
 */
async function groupIdentityCheck(): Promise<void> {
  let kinds: string[];
  try {
    kinds = sandboxGroupIdentityKinds(await az(["resource", "show", "--ids", sandboxGroupScope, "--query", "identity", "-o", "json"]));
  } catch (error) {
    console.warn(`warning: cannot read the identity of the sandbox group: ${(error as Error).message}`);
    return;
  }
  if (kinds.length) {
    console.warn(
      `warning: the sandbox group "${sandboxGroup}" has a managed identity (${kinds.join(", ")}). Each sandbox can get a token ` +
        `of it from the platform (IDENTITY_ENDPOINT). Sand does not need it: remove it with ` +
        `"aca sandboxgroup identity remove --group ${sandboxGroup} --system-assigned" (or --user-assigned <id>). See docs/deploy-new-tenant.md.`,
    );
  } else {
    console.log(`the sandbox group "${sandboxGroup}" has no managed identity`);
  }
}

type DiskImage = { name: string; labels?: Record<string, string>; status?: { state?: string; createdAt?: string } };

/**
 * The newest disk image with the name that is ready. The service takes the same one. With `waitForRole`, a refused
 * list is tried again for up to 5 minutes: a data role that the deploy just gave can need some minutes.
 */
async function newestDisk(name: string, waitForRole = false): Promise<DiskImage | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const disks = JSON.parse((await aca(["sandboxgroup", "disk", "list", "--group", sandboxGroup, "-o", "json"])) || "[]") as DiskImage[];
      return disks
        .filter((disk) => disk.name === name && disk.status?.state === "Ready")
        .sort((a, b) => (b.status?.createdAt ?? "").localeCompare(a.status?.createdAt ?? ""))[0];
    } catch (error) {
      const refused = /Forbidden|Unauthorized|\b40[13]\b|AuthorizationFailed|PermissionDenied/i.test((error as Error).message);
      if (!waitForRole || !refused || attempt >= 20) throw error;
      console.log("the disk images cannot be listed yet (the new role); waiting");
      await Bun.sleep(15_000);
      // The wait for the role can last 5 minutes: longer than the federated assertion.
      await ensureFreshLogin();
    }
  }
}

// The ID paths of the Azure Artifacts feeds, read before the disk image: a disk image takes 10 to 25 minutes, and in
// GitHub Actions the federated assertion of the login lives about 5 minutes (AADSTS700024), so a first token for a new
// resource (Azure DevOps) after the disk image fails. The login is made fresh first (the release upload before it can be long).
if (feedCatalog.size > 0) await ensureFreshLogin();
const feedsText = feedCatalog.size > 0 ? await feedsWithIds(values.feeds!) : "";

const diskName = values["sandbox-image"]!;
const baseImage = Boolean(values["base-image"]);
const baseImageIfNeeded = Boolean(values["base-image-if-needed"]);
if ((baseImage || baseImageIfNeeded) && !sandboxGroup) {
  console.error("--base-image and --base-image-if-needed need --sandbox-group");
  process.exit(2);
}
if (sandboxGroup) {
  step("Disk image");
  await ensureFreshLogin();
  // The disk images are data of the sandbox group: the deployer needs the data role to list and make them.
  if (baseImage || baseImageIfNeeded) await diskDataRole(deployerObjectId, deployerType);
  let disk: DiskImage | undefined | null;
  try {
    disk = await newestDisk(diskName, baseImage || baseImageIfNeeded);
  } catch (error) {
    // --base-image-if-needed must know the recipe: it does not make a disk image blind, and it does not skip it silently.
    if (baseImageIfNeeded && !baseImage) {
      throw new Error(`--base-image-if-needed cannot read the disk images of the sandbox group: ${(error as Error).message}`);
    }
    console.warn(`warning: cannot read the disk images of the sandbox group: ${(error as Error).message}`);
    disk = null;
  }
  // With no option and no list, there is only the warning above. --base-image makes the disk image in each case.
  const plan = disk === null && !baseImage ? undefined : diskImagePlan(disk ?? undefined, IMAGE_VERSION, { always: baseImage, ifNeeded: baseImageIfNeeded });
  if (plan) (plan.warning ? console.warn : console.log)(`${plan.warning ? "warning: " : ""}disk image "${diskName}": ${plan.message}`);
  if (plan?.build) await buildDisk(diskName);
  // A new login of the workflow for each later az use if the build (or the list) was long.
  await ensureFreshLogin();
  await groupIdentityCheck();
}

/**
 * True: the relay container group must be deployed (it is not there, it has another image, or another restart
 * policy). A PUT of a group that is there can restart it, thus a deploy with no change leaves it alone. A group with
 * another restart policy (`Always`, before the idle stop of the relay) is deleted first: Azure changes a restart policy only with a delete
 * (https://learn.microsoft.com/azure/container-instances/container-instances-update, "Properties that require container
 * delete"). The group has no state; the control plane starts it again on use.
 */
async function relayGroupChange(image: string): Promise<boolean> {
  const name = `${prefix}-relay`;
  const text = await az(
    ["container", "show", "--subscription", subscription, "--resource-group", group, "--name", name, "--query", "{image:containers[0].image,restartPolicy:restartPolicy}", "-o", "json"],
    { allowFailure: true },
  );
  let current: { image?: string; restartPolicy?: string } | null = null;
  try {
    current = text.trim() ? (JSON.parse(text) as { image?: string; restartPolicy?: string }) : null;
  } catch {
    current = null;
  }
  const plan = relayGroupPlan(current, image);
  if (plan !== "keep" && current) {
    console.log("waiting for the relay container group to finish its current operation");
    const state = await waitForRelayProvisioningState(() =>
      az(["container", "show", "--subscription", subscription, "--resource-group", group, "--name", name, "--query", "provisioningState", "-o", "tsv"]),
    );
    console.log(`the relay container group provisioning state is ${state}`);
  }
  if (plan === "recreate") {
    console.log(`the relay container group has the restart policy ${current?.restartPolicy ?? "Always"}, not OnFailure: it is deleted and made again`);
    await az(["container", "delete", "--subscription", subscription, "--resource-group", group, "--name", name, "--yes", "-o", "none"]);
  }
  return plan !== "keep";
}

let relay: { relayImage: string; relayDeployGroup: boolean } | undefined;
if (dockerRelay) {
  step("Relay container group");
  await ensureFreshLogin();
  relay = { relayImage, relayDeployGroup: await relayGroupChange(relayImage) };
  console.log(relay.relayDeployGroup ? "the relay container group is deployed (new, a new image, or a new restart policy)" : "the relay container group has this image and restart policy: not deployed again");
}

console.log(`image: ${image}`);

// The MCP gateways: existing gateways only (docs/mcp.md). Sand deploys no gateway (0.19.0).
const gateways = plannedGateways(values.gateway);

step("Service");
await ensureFreshLogin();
// Only the relay container gets the token from the template (a secure parameter); the service reads Key Vault.
const relayToken = dockerRelay
  ? await az(["keyvault", "secret", "show", "--vault-name", vault, "--name", "relay-token", "--query", "value", "-o", "tsv"])
  : "";
const platformStatus = platformStatusParameters(process.env);
if (platformStatus.warning) console.warn(`warning: ${platformStatus.warning}`);
else if (platformStatus.platformStatusKey) console.log("platform status: the service gets a status endpoint for the dashboard");
const outputs = await deployment({
  ...base,
  deployApp: true,
  image,
  entraTenantId: tenantId,
  entraClientId: clientId,
  entraScope: values["entra-scope"]!,
  allowedUsers: values["allowed-users"]!,
  minReplicas: Number(values["min-replicas"]),
  githubClientId: values["github-client-id"]!,
  githubAppId,
  githubAppKey,
  azureDevOpsOrgs,
  azureDevOpsGitIdentity,
  gitRepositories: values["git-repositories"] ?? "",
  feeds: feedsText,
  gitIdentityIds: await gitIdentityResourceIds(),
  feedsIdentity,
  feedIdentityIds: await identityResourceIds(feedSources.identities, '"feeds" (credential.agent.managedIdentity)'),
  webClientId: web ? cliClientId : "",
  cliClientId,
  terminals: web,
  sandboxGroupName: sandboxGroup,
  sandboxResourceGroup,
  sandboxImage: values["sandbox-image"]!,
  identities,
  ...(values["sandbox-region"] ? { sandboxRegion: values["sandbox-region"] } : {}),
  serviceCallers: callerSettings.serviceCallers,
  personClients: callerSettings.personClients,
  webOrigins: callerSettings.webOrigins,
  tokenAudienceDeny: values["token-audience-deny"] ?? "",
  // The MCP gateways and the admin catalog (docs/mcp.md). The key of a sharedKey gateway is the Key Vault secret
  // gateway-key-<name>; put it in the vault before the deploy.
  gateways: gateways.length ? JSON.stringify(gateways) : "",
  gatewayKeys: gatewayKeySecrets(gateways),
  mcpServers: values["mcp-servers"] ?? "",
  notifyTeams: values["notify-teams"]!,
  platformStatusKey: platformStatus.platformStatusKey,
  platformDashboardIds: platformStatus.platformDashboardIds,
  dockerRelay,
  relayAddressSpace: relaySpace,
  buildkitImage,
  ...(relay ? { ...relay, relayToken } : {}),
  // Only with store.url: a profile without it gives the parameters as before.
  ...store,
});

const url = outputs.url!.value;
if (azureDevOpsGitIdentity) azureDevOpsGitSteps(outputs.azureDevOpsGitPrincipalId!.value);
if (feedsIdentity) feedsIdentitySteps(outputs.feedsClientId!.value, outputs.feedsPrincipalId!.value);
if (web && !skipEntra) await webRedirect(cliObjectId, url);
console.log(`\nThe control plane is at ${url}`);
// The release workflow registers the deploy with the platform dashboard at this address.
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `url=${url}\n`);
console.log(JSON.stringify({ control: { url, tenantId, clientId, scope: values["entra-scope"] }, entra: { clientId: cliClientId, tenantId } }, null, 2));
