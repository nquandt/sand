/**
 * The inputs of a deploy of the control plane (scripts/deploy-control.ts): the profile, the flags and the files they
 * name, read and checked. The deploy and its `--plan` both take them from here, so a plan checks exactly what a deploy
 * checks. Nothing here calls Azure.
 */
import { parseAgentSettings } from "../src/control/agents.ts";
import { parseOrganizations } from "../src/control/azure-devops.ts";
import { feedCredentialSources, parseFeedCatalog, unknownIdentityFeeds } from "../src/control/feeds.ts";
import { parseKeyVaultKeyId } from "../src/control/github-app.ts";
import { deploymentCallerEnvironment, gatewayKeySecrets, gitRepositoriesWarning, parseDeploymentArgs, plannedGateways, relayAddressSpace, storeParameters } from "./deployment-config.ts";

/** A profile or a flag that is not valid. The deploy prints the message and exits with the code 2. */
export class DeployInputError extends Error {}

/** Where the notes and warnings of the check go (console in the script, a list in a test). */
export type InputLog = { log: (text: string) => void; warn: (text: string) => void };

/**
 * Read and check the inputs: `argv` are the arguments of the script, `profileText` the text of `--config` (if any),
 * `readText` reads a file that the inputs name (`--identities`). Throws DeployInputError (or the error of a parser)
 * before any change; prints the notes and warnings to `out`.
 */
export async function deployInputs(
  argv: string[],
  profileText: string | undefined,
  options: { env: Record<string, string | undefined>; now?: Date; readText: (path: string) => Promise<string>; out?: InputLog },
) {
  const out = options.out ?? { log: console.log, warn: console.warn };
  const { values, reuse, budget, notes, storeUrl, storeUrlFromEnv } = parseDeploymentArgs(argv, profileText, options.now ?? new Date(), options.env);
  for (const note of notes) out.warn(`note: ${note}`);
  const gitListWarning = gitRepositoriesWarning(values);
  if (gitListWarning) out.warn(`warning: ${gitListWarning}`);
  // The store (profile field store.url): read the token before a change in Azure. None for the file store.
  let store: ReturnType<typeof storeParameters>;
  try {
    store = storeParameters(storeUrl, options.env);
  } catch (error) {
    throw new DeployInputError((error as Error).message);
  }
  // A URL from SAND_STORE_URL (a secret) is not printed.
  if (storeUrl) out.log(`store: the sqliteless database ${storeUrlFromEnv ? "of SAND_STORE_URL" : storeUrl} (the token is a secret of the app)`);
  const subscription = required(values, "subscription");
  const githubAppId = values["github-app-id"]!;
  let githubAppKey = values["github-app-key"]!;
  if (Boolean(githubAppId) !== Boolean(githubAppKey) || (githubAppId && !values["github-client-id"])) {
    throw new DeployInputError("give --github-app-id and --github-app-key together, with --github-client-id of the same App");
  }
  if (githubAppKey) githubAppKey = parseKeyVaultKeyId(githubAppKey);
  // Checked before a change in Azure. The service reads the same list (SAND_AZURE_DEVOPS_ORGS).
  const azureDevOpsOrgs = values["azure-devops-orgs"] ? parseOrganizations(values["azure-devops-orgs"]).join(",") : "";
  // Read the identities before a change in Azure: a file that is not valid stops the script here.
  const identitySettings = values.identities ? parseAgentSettings(await options.readText(values.identities)) : undefined;
  // The feed catalog (docs/package-feeds.md): not valid, or a name in identities[].feeds that it does not have, stops the
  // script here, as it would stop the service.
  const feedCatalog = parseFeedCatalog(values.feeds);
  const unknownFeedNames = unknownIdentityFeeds(feedCatalog, identitySettings?.identities ?? []);
  if (unknownFeedNames.length > 0) {
    throw new DeployInputError(`the identities file names feeds that "feeds" does not have: ${unknownFeedNames.join(", ")}`);
  }
  /** The keys of the GitHub Apps: the default App and each named App of the identities file. */
  const githubAppKeys: { app: string; keyId: string }[] = [
    ...(githubAppKey ? [{ app: "the default App", keyId: githubAppKey }] : []),
    ...Object.entries(identitySettings?.gitApps ?? {}).flatMap(([name, item]) => ("key" in item ? [{ app: `the App "${name}"`, keyId: item.key }] : [])),
  ];
  /** The named Azure DevOps credentials of the identities file: managed identities, by client ID. */
  const gitIdentityClientIds = Object.values(identitySettings?.gitApps ?? {}).flatMap((item) => ("managedIdentity" in item ? [item.managedIdentity] : []));
  if (Object.values(identitySettings?.gitApps ?? {}).some((item) => "key" in item) && !values["github-client-id"]) {
    out.warn('the identities file has GitHub Apps in "gitApps", but there is no --github-client-id: the service then has no Git proxy for GitHub');
  }
  const azureDevOpsGitIdentity = Boolean(values["azure-devops-git-identity"]);
  const feedsIdentity = Boolean(values["feeds-identity"]);
  const feedSources = feedCredentialSources(feedCatalog);
  if ((azureDevOpsGitIdentity || gitIdentityClientIds.length) && !azureDevOpsOrgs) {
    throw new DeployInputError("--azure-devops-git-identity and managed identities in \"gitApps\" need --azure-devops-orgs");
  }
  const group = required(values, "resource-group");
  const registry = required(values, "registry");
  const prefix = values.prefix!;
  const dockerRelay = Boolean(values["docker-relay"]);
  const buildkitMirrorOn = Boolean(values["buildkit-mirror"]);
  if (dockerRelay && !values["sandbox-group"]) {
    throw new DeployInputError("--docker-relay needs --sandbox-group: the relay is for the sandboxes of the group");
  }
  if ((values["base-image"] || values["base-image-if-needed"]) && !values["sandbox-group"]) {
    throw new DeployInputError("--base-image and --base-image-if-needed need --sandbox-group");
  }
  const relaySpace = relayAddressSpace(values["relay-address-space"]!);
  // --plan changes nothing and shows the service: a step that makes no service has nothing to show.
  if (values.plan && (values["stage-image"] !== undefined || values["apps-only"])) {
    throw new DeployInputError("--plan shows the settings of the service: it does not go with --stage-image or --apps-only");
  }
  return {
    values, reuse, budget, storeUrl, storeUrlFromEnv, store, subscription, githubAppId, githubAppKey, azureDevOpsOrgs,
    identitySettings, feedCatalog, githubAppKeys, gitIdentityClientIds, azureDevOpsGitIdentity, feedsIdentity, feedSources,
    group, registry, prefix, dockerRelay, buildkitMirrorOn, relaySpace,
  };
}

export type DeployInputs = Awaited<ReturnType<typeof deployInputs>>;

/** The parameters of infra/control.bicep. */
export type TemplateParameters = Record<string, string | boolean | number | object>;

/** The parameters of the base resources (the first deployment of infra/control.bicep, with no app). */
export function baseParameters(inputs: DeployInputs, deployer: { id: string; type: "User" | "ServicePrincipal" }): TemplateParameters {
  const { values, prefix, budget } = inputs;
  const base: TemplateParameters = {
    prefix, deployerObjectId: deployer.id, deployerType: deployer.type, syncInterval: values["sync-interval"]!,
    allowedUsers: values["allowed-users"]!, ...budget,
    adminUsers: values["admin-users"]!,
  };
  if (values.location) base.location = values.location;
  return base;
}

/**
 * The parameters of the deployment with the service (infra/control.bicep, deployApp): the base parameters and the
 * values that the steps of the deploy found (`resolved`). The deploy and `--plan` both build them here.
 */
export function controlParameters(
  inputs: DeployInputs,
  base: TemplateParameters,
  resolved: {
    image: string;
    tenantId: string;
    clientId: string;
    cliClientId: string;
    feedsText: string;
    gitIdentityIds: string[];
    feedIdentityIds: string[];
    identities: string;
    platformStatus: { platformStatusKey: string; platformDashboardIds: string };
    buildkitImage: string;
    relay?: { relayImage: string; relayDeployGroup: boolean };
    relayToken?: string;
  },
): TemplateParameters {
  const { values, githubAppId, githubAppKey, azureDevOpsOrgs, azureDevOpsGitIdentity, feedsIdentity, dockerRelay, relaySpace, store } = inputs;
  const web = !values["no-web"];
  const callerSettings = deploymentCallerEnvironment(values, resolved.cliClientId, resolved.cliClientId);
  // The MCP gateways: existing gateways only (docs/mcp.md). Sand deploys no gateway (0.19.0).
  const gateways = plannedGateways(values.gateway);
  return {
    ...base,
    deployApp: true,
    image: resolved.image,
    entraTenantId: resolved.tenantId,
    entraClientId: resolved.clientId,
    entraScope: values["entra-scope"]!,
    allowedUsers: values["allowed-users"]!,
    minReplicas: Number(values["min-replicas"]),
    githubClientId: values["github-client-id"]!,
    githubAppId,
    githubAppKey,
    azureDevOpsOrgs,
    azureDevOpsGitIdentity,
    gitRepositories: values["git-repositories"] ?? "",
    feeds: resolved.feedsText,
    gitIdentityIds: resolved.gitIdentityIds,
    feedsIdentity,
    feedIdentityIds: resolved.feedIdentityIds,
    webClientId: web ? resolved.cliClientId : "",
    cliClientId: resolved.cliClientId,
    terminals: web,
    sandboxGroupName: values["sandbox-group"]!,
    sandboxResourceGroup: values["sandbox-resource-group"] ?? inputs.group,
    sandboxImage: values["sandbox-image"]!,
    identities: resolved.identities,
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
    platformStatusKey: resolved.platformStatus.platformStatusKey,
    platformDashboardIds: resolved.platformStatus.platformDashboardIds,
    dockerRelay,
    relayAddressSpace: relaySpace,
    buildkitImage: resolved.buildkitImage,
    ...(resolved.relay ? { ...resolved.relay, relayToken: resolved.relayToken ?? "" } : {}),
    // Only with store.url: a profile without it gives the parameters as before.
    ...store,
  };
}

function required(values: Partial<Record<"subscription" | "resource-group" | "registry", string>>, name: "subscription" | "resource-group" | "registry"): string {
  const value = values[name];
  if (!value) throw new DeployInputError(`give --${name}`);
  return value;
}
