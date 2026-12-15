// The sand control plane: one service for all engineers of a tenant.
// Use `bun scripts/deploy-control.ts` to deploy it. No value of one tenant is in this file.

@description('The region of all resources.')
param location string = resourceGroup().location

@description('The start of each resource name.')
param prefix string = 'sand'

@description('The object ID of the person or pipeline that deploys. It can write the secrets of the Key Vault.')
param deployerObjectId string

@allowed(['User', 'ServicePrincipal'])
param deployerType string = 'User'

@description('False: make only the base resources (identity, Key Vault, logs, store). True: also the service.')
param deployApp bool = false

@description('The image of the service, with the registry and the tag (ghcr.io/<owner>/sand-control:<tag>, a public package).')
param image string = ''

@description('The Entra tenant whose users can use the service.')
param entraTenantId string = tenant().tenantId

@description('The application (client) ID of the API app registration.')
param entraClientId string = ''

@description('The scope that a user token must have.')
param entraScope string = 'sand.use'

@description('Nonempty JSON array of admitted Entra user object IDs. The deploy script validates and normalizes it before making any Azure change.')
param allowedUsers string

@description('JSON array of administrator Entra user object IDs. Empty disables user management. Administrators are always admitted and cannot be disabled through the API.')
param adminUsers string = '[]'

@description('Monthly resource-group cost budget in the subscription billing currency. 0: no budget.')
@minValue(0)
param budgetAmount int = 0

@description('Email recipient for resource-group budget alerts.')
param budgetEmail string = ''

@description('Budget start at UTC midnight on the first of the current month or within the next 12 months; supplied by the deploy script.')
param budgetStartDate string = ''

@description('Budget end at UTC midnight after its start; supplied by the deploy script.')
param budgetEndDate string = ''

@description('The client ID of the GitHub App for the Git proxy (see docs/git.md). Empty: no Git proxy for GitHub.')
param githubClientId string = ''

@description('The Azure DevOps organizations that the Git proxy serves, separated by commas (see docs/azure-devops-design.md). Empty: no Git proxy for Azure DevOps.')
param azureDevOpsOrgs string = ''

@description('The repository list of the deployment, JSON { read, write, outside } (see docs/repository-approvals.md). Empty: no limit.')
param gitRepositories string = ''

@description('The feed catalog of the deployment, JSON name to entry, with no secret (see docs/package-feeds.md). Empty: no feeds.')
param feeds string = ''

@description('True: make the managed identity "<prefix>-feeds-id" and give it to the service, as the credential of feeds for agent work (credential.agent.managedIdentity, docs/package-feeds.md, section 6). It has no role in Azure; an administrator gives it read access in Azure DevOps.')
param feedsIdentity bool = false

@description('The resource IDs of the managed identities that the feed catalog names (credential.agent.managedIdentity). The deploy script finds them.')
param feedIdentityIds array = []

@description('True: make the managed identity "<prefix>-ado-git-id" and give it to the service, as the default Git credential of the agent identities with a Git policy for Azure DevOps (see docs/azure-devops-design.md, section 6). An administrator adds it to the Azure DevOps organization. Needs azureDevOpsOrgs.')
param azureDevOpsGitIdentity bool = false

@description('The resource IDs of more user-assigned managed identities for the service: the named Azure DevOps credentials ("gitApps" with "managedIdentity") of the identities file. The deploy script finds them.')
param gitIdentityIds array = []

@description('Preview. The App ID of the same GitHub App, for the installation tokens of agent identities with a Git policy (see docs/git.md). Empty: no installation tokens.')
param githubAppId string = ''

@description('Preview. The identifier of the private key of the GitHub App in Key Vault: "https://<vault>/keys/<name>/<version>". The key cannot be exported. The identity of the service needs the role "Key Vault Crypto User" on it; the deploy script gives it.')
param githubAppKey string = ''

@description('The client ID of the public app registration that the web app signs in with. Empty: the service has no web app.')
param webClientId string = ''

@description('The client ID of the public app registration that the sand CLI signs in with. The service gives it to a new CLI.')
param cliClientId string = ''

@description('True: the service opens terminals in sandboxes. The Key Vault must have the secret "link-key".')
param terminals bool = false

@description('The name of the sandbox group (Azure Container Apps Sandboxes) for the cloud sandboxes of the service. Empty: the service makes no cloud sandboxes. The identity of the service must have a data role on the group; the deploy script gives it.')
param sandboxGroupName string = ''

@description('The resource group of the sandbox group.')
param sandboxResourceGroup string = resourceGroup().name

@description('The region of the sandbox group.')
param sandboxRegion string = location

@description('The relay of the Docker tunnel (docs/docker-design.md, "Slice 3 of the relay: built"): a VNet, the VNet connection of the sandbox group, and the relay container group. Off by default: a deploy without it changes nothing. Needs sandboxGroupName.')
param dockerRelay bool = false

@description('The address space of the relay VNet. The sandboxes get its first /24, the relay the first /29 of its second /24. It must not overlap another network of the sandbox group.')
param relayAddressSpace string = '10.61.0.0/16'

@description('The mirror of the BuildKit image of the sandboxes, by digest (ghcr.io/<owner>/moby/buildkit@sha256:...): SAND_DOCKER_BUILDKIT_IMAGE. Empty: the pinned image of Docker Hub.')
param buildkitImage string = ''

@description('The relay image (ghcr.io/<owner>/iroh-relay:<version>-<digest>). The deploy script builds it once for each content of images/relay.')
param relayImage string = ''

@secure()
@description('The access token of the relay: the Key Vault secret relay-token, read by the deploy script. Only the relay container gets it here; the service reads it from Key Vault.')
param relayToken string = ''

@description('False: the relay container group exists with relayImage and the restart policy OnFailure, and is not deployed again (a PUT can restart it).')
param relayDeployGroup bool = true

@description('The name of the VNet connection of the sandbox group.')
param relayVnetConnection string = '${prefix}-relay'

@description('The disk image of a cloud sandbox with no image in the request.')
param sandboxImage string = 'sand-base'

@description('The agent identities that sandboxes can use, as JSON (see docs/agent-identity.md). Empty: no sandbox gets an Azure identity. The identity of the service must be a federated credential of each blueprint; the deploy script makes it. It can also hold named GitHub Apps ("gitApps", preview; see docs/git.md).')
param identities string = ''

@description('JSON array for SAND_SERVICES. Empty disables service callers.')
param serviceCallers string = ''

@description('JSON array for SAND_GATEWAYS (the MCP gateways, docs/mcp.md). Empty: no gateway.')
param gateways string = ''

@description('The Key Vault secrets of the sharedKey gateways: [{ name: "gateway-key-<name>", env: "SAND_GATEWAY_KEY_<NAME>" }]. The operator puts each secret in the vault before the deploy.')
param gatewayKeys array = []

@description('Use the pre-created Key Vault secret notify-teams-url as the deployment-wide Teams Workflows channel.')
param notifyTeams bool = false

@description('JSON object for SAND_MCP_SERVERS (the admin catalog of MCP servers). Empty: the default gateways only.')
param mcpServers string = ''

@description('JSON array for SAND_PERSON_CLIENTS. Empty leaves the setting unset.')
param personClients string = ''

@description('JSON array of allowed HTTPS browser origins for SAND_WEB_ORIGINS. Empty disables cross-origin API access.')
param webOrigins string = ''

@description('JSON array for SAND_TOKEN_AUDIENCE_DENY: the audiences that no sandbox gets a token for. Empty leaves the setting unset.')
param tokenAudienceDeny string = ''

@description('The time between two syncs of the SQLite file to Blob Storage. A crash of the writer loses the writes after the last sync.')
param syncInterval string = '1s'

@description('The sqliteless database of the store, https://<host>/<db>/ (docs/control-plane.md, "The two stores"). Empty: the SQLite file with Litestream.')
param storeUrl string = ''

@description('The bearer token of the sqliteless database (storeUrl). The deploy reads it from SAND_DB_TOKEN.')
@secure()
param storeToken string = ''

@description('The secret key of the status endpoint for the platform dashboard (platform ADR 0009), 64 hex characters. Empty: no status endpoint.')
@secure()
param platformStatusKey string = ''

@description('The endpoint IDs of the platform dashboard that may ask for the status, with commas. Empty: no status endpoint.')
param platformDashboardIds string = ''

@description('The minimum number of copies of the service. 0: the service sleeps when there are no requests, and a request refreshes the logins of its caller. 1: the refresh job always runs.')
@allowed([0, 1])
param minReplicas int = 0

@description('The processor part of the service container.')
param cpu string = '0.5'

@description('The memory of the service container.')
param memory string = '1Gi'


// The store is the sqliteless database of storeUrl, not the SQLite file.
var remoteStore = !empty(storeUrl)

// The secrets of the sharedKey gateways (docs/mcp.md). For-expressions stay out of concat() (BCP138).
// The address is built from the vault name: a for-body of a variable cannot use a runtime value (BCP182).
var gatewaySecretRefs = [for key in gatewayKeys: { name: key.name, keyVaultUrl: 'https://${vaultName}${az.environment().suffixes.keyvaultDns}/secrets/${key.name}', identity: identity.id }]
var gatewaySecretEnv = [for key in gatewayKeys: { name: key.env, secretRef: key.name }]
var platformStatus = !empty(platformStatusKey) && !empty(platformDashboardIds)
var unique = uniqueString(resourceGroup().id)
var useRelay = deployApp && dockerRelay && !empty(sandboxGroupName)
var vaultName = '${take(replace(prefix, '-', ''), 7)}-kv-${unique}'
var storageName = take('${replace(prefix, '-', '')}st${unique}', 24)
var replicaContainer = 'sqlite'
var replicaPath = 'control'
var releaseContainer = 'releases'
var sessionFilesContainer = 'sessions'
var dataPath = '/data'

// Built-in roles.
var roleSecretsUser = '4633458b-17de-408a-b874-0445c86b69e6'
var roleSecretsOfficer = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'
var roleBlobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'

// Alerts are informational, not a spending cap. This budget covers this resource group only.
resource budget 'Microsoft.Consumption/budgets@2024-08-01' = if (budgetAmount > 0) {
  name: '${prefix}-monthly'
  properties: {
    amount: budgetAmount
    category: 'Cost'
    timeGrain: 'Monthly'
    timePeriod: { startDate: budgetStartDate, endDate: budgetEndDate }
    notifications: {
      actual50: {
        enabled: true
        operator: 'GreaterThanOrEqualTo'
        threshold: 50
        thresholdType: 'Actual'
        contactEmails: [budgetEmail]
      }
      actual80: {
        enabled: true
        operator: 'GreaterThanOrEqualTo'
        threshold: 80
        thresholdType: 'Actual'
        contactEmails: [budgetEmail]
      }
      actual100: {
        enabled: true
        operator: 'GreaterThanOrEqualTo'
        threshold: 100
        thresholdType: 'Actual'
        contactEmails: [budgetEmail]
      }
    }
  }
}

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${prefix}-control-id'
  location: location
}

// The default Git credential of the agent identities for Azure DevOps. It has no role in Azure: its only access is
// the access that an administrator gives it in the Azure DevOps organization.
resource adoGitIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (azureDevOpsGitIdentity) {
  name: '${prefix}-ado-git-id'
  location: location
}

// The credential of feeds for agent work. Separate from the Git identity, so that each path has only its own access.
resource feedsIdentityResource 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = if (feedsIdentity) {
  name: '${prefix}-feeds-id'
  location: location
}

// The identities of the service: its own, the Git credentials for Azure DevOps, and the credentials of the feeds.
var gitIdentities = union(
  azureDevOpsGitIdentity ? { '${adoGitIdentity.id}': {} } : {},
  toObject(gitIdentityIds, id => string(id), id => {}),
  feedsIdentity ? { '${feedsIdentityResource.id}': {} } : {},
  toObject(feedIdentityIds, id => string(id), id => {})
)

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: vaultName
  location: location
  properties: {
    tenantId: tenant().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
  }
}

resource vaultRead 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, identity.id, roleSecretsUser)
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleSecretsUser)
  }
}

resource vaultWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: vault
  name: guid(vault.id, deployerObjectId, roleSecretsOfficer)
  properties: {
    principalId: deployerObjectId
    principalType: deployerType
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleSecretsOfficer)
  }
}

resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: '${prefix}-logs'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    workspaceCapping: { dailyQuotaGb: json('0.1') }
  }
}

resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: '${prefix}-env'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
  }
}

// The copy of the SQLite file and the lock blob. Only the identity of the service can read them: keys are off.
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    allowSharedKeyAccess: false
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource replica 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: replicaContainer
}

// The state of the sessions outside the sandboxes (docs/session-state.md). No public access. The managed identity
// writes it with the same role as the replica.
resource sessionFiles 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: sessionFilesContainer
}

// The `sand` programs that the service gives to the engineers ("sand update"). No public access.
resource releases 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: releaseContainer
}

// The deploy script uploads the programs with the sign-in of the deployer: the account has no keys.
resource releaseUpload 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, deployerObjectId, roleBlobDataContributor)
  properties: {
    principalId: deployerObjectId
    principalType: deployerType
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleBlobDataContributor)
  }
}

// The writer needs "Contributor". A copy that only reads needs "Storage Blob Data Reader" only.
resource replicaWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, identity.id, roleBlobDataContributor)
  properties: {
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleBlobDataContributor)
  }
}

// The relay of the Docker tunnel, in the region of the sandbox group (the VNet connection needs the VNet there).
module relay 'relay.bicep' = if (useRelay) {
  name: '${prefix}-relay'
  params: {
    location: sandboxRegion
    prefix: prefix
    addressSpace: relayAddressSpace
    image: relayImage
    relayToken: relayToken
    controlPrincipalId: identity.properties.principalId
    deployGroup: relayDeployGroup
  }
}

module relayNetwork 'relay-network.bicep' = if (useRelay) {
  name: '${prefix}-relay-network'
  scope: resourceGroup(sandboxResourceGroup)
  params: {
    sandboxGroupName: sandboxGroupName
    location: sandboxRegion
    name: relayVnetConnection
    subnetId: relay!.outputs.sandboxSubnetId
  }
}

resource app 'Microsoft.App/containerApps@2024-03-01' = if (deployApp) {
  name: '${prefix}-control'
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: union({ '${identity.id}': {} }, gitIdentities)
  }
  // Deploy the relay first: its ACI PUT can restart the group. RelayLife treats nonterminal provisioning states as
  // starting and does not send start/stop while the group is changing.
  dependsOn: [vaultRead, replica, replicaWrite, relay]
  properties: {
    environmentId: environment.id
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: { external: true, targetPort: 8080, transport: 'auto', allowInsecure: false }
      secrets: concat(
        [{ name: 'seal-key', keyVaultUrl: '${vault.properties.vaultUri}secrets/seal-key', identity: identity.id }],
        terminals
          ? [{ name: 'link-key', keyVaultUrl: '${vault.properties.vaultUri}secrets/link-key', identity: identity.id }]
          : [],
        platformStatus ? [{ name: 'platform-status-key', value: platformStatusKey }] : [],
        useRelay
          ? [{ name: 'relay-token', keyVaultUrl: '${vault.properties.vaultUri}secrets/relay-token', identity: identity.id }]
          : [],
        notifyTeams ? [{ name: 'notify-teams-url', keyVaultUrl: '${vault.properties.vaultUri}secrets/notify-teams-url', identity: identity.id }] : [],
        remoteStore ? [{ name: 'sand-db-token', value: storeToken }] : [],
        gatewaySecretRefs
      )
    }
    template: {
      containers: [
        {
          name: 'control'
          image: image
          resources: { cpu: json(cpu), memory: memory }
          env: concat(
            [
              { name: 'SAND_ENTRA_TENANT_ID', value: entraTenantId }
              { name: 'SAND_ENTRA_CLIENT_ID', value: entraClientId }
              { name: 'SAND_ENTRA_SCOPE', value: entraScope }
              { name: 'SAND_ALLOWED_USERS', value: allowedUsers }
              { name: 'SAND_ADMIN_USERS', value: adminUsers }
              { name: 'SAND_GITHUB_CLIENT_ID', value: githubClientId }
              { name: 'SAND_AZURE_DEVOPS_ORGS', value: azureDevOpsOrgs }
              { name: 'SAND_SEAL_KEY', secretRef: 'seal-key' }
              { name: 'SAND_WEB_CLIENT_ID', value: webClientId }
              { name: 'SAND_CLI_CLIENT_ID', value: cliClientId }
              // The address that a sandbox uses for the service.
              { name: 'SAND_PUBLIC_URL', value: 'https://${prefix}-control.${environment.properties.defaultDomain}' }
              // The Azure SDK in the service and in Litestream uses this value to select the identity.
              { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
            ],
            terminals ? [{ name: 'SAND_LINK_KEY', secretRef: 'link-key' }] : [],
            platformStatus
              ? [
                  { name: 'PLATFORM_STATUS_KEY', secretRef: 'platform-status-key' }
                  { name: 'PLATFORM_DASHBOARD_IDS', value: platformDashboardIds }
                ]
              : [],
            empty(identities) ? [] : [{ name: 'SAND_IDENTITIES', value: identities }],
            empty(gitRepositories) ? [] : [{ name: 'SAND_GIT_REPOSITORIES', value: gitRepositories }],
            empty(feeds) ? [] : [{ name: 'SAND_FEEDS', value: feeds }, { name: 'SAND_KEY_VAULT_URL', value: vault.properties.vaultUri }],
            empty(serviceCallers) ? [] : [{ name: 'SAND_SERVICES', value: serviceCallers }],
            empty(gateways) ? [] : [{ name: 'SAND_GATEWAYS', value: gateways }],
            notifyTeams ? [{ name: 'SAND_NOTIFY_TEAMS_URL', secretRef: 'notify-teams-url' }] : [],
            empty(mcpServers) ? [] : [{ name: 'SAND_MCP_SERVERS', value: mcpServers }],
            gatewaySecretEnv,
            empty(personClients) ? [] : [{ name: 'SAND_PERSON_CLIENTS', value: personClients }],
            empty(webOrigins) ? [] : [{ name: 'SAND_WEB_ORIGINS', value: webOrigins }],
            empty(tokenAudienceDeny) ? [] : [{ name: 'SAND_TOKEN_AUDIENCE_DENY', value: tokenAudienceDeny }],
            azureDevOpsGitIdentity ? [{ name: 'SAND_AZURE_DEVOPS_GIT_CLIENT_ID', value: adoGitIdentity!.properties.clientId }] : [],
            empty(githubAppId)
              ? []
              : [
                  { name: 'SAND_GITHUB_APP_ID', value: githubAppId }
                  { name: 'SAND_GITHUB_APP_KEY', value: githubAppKey }
                ],
            empty(sandboxGroupName)
              ? []
              : [
                  { name: 'SAND_AZURE_SUBSCRIPTION', value: subscription().subscriptionId }
                  { name: 'SAND_AZURE_RESOURCE_GROUP', value: sandboxResourceGroup }
                  { name: 'SAND_AZURE_GROUP', value: sandboxGroupName }
                  { name: 'SAND_AZURE_REGION', value: sandboxRegion }
                  { name: 'SAND_AZURE_IMAGE', value: sandboxImage }
                ],
            // The relay of the Docker tunnel: SAND_DOCKER_TUNNEL=exec in the app is the rollback (docs/upgrades).
            useRelay
              ? [
                  { name: 'SAND_DOCKER_TUNNEL', value: 'relay' }
                  { name: 'SAND_DOCKER_RELAY_URL', value: relay!.outputs.url }
                  { name: 'SAND_DOCKER_RELAY_ADDRESSES', value: join(relay!.outputs.addresses, ',') }
                  { name: 'SAND_DOCKER_RELAY_TOKEN', secretRef: 'relay-token' }
                  { name: 'SAND_DOCKER_RELAY_ID', value: relay!.outputs.groupId }
                  { name: 'SAND_AZURE_VNET_CONNECTION', value: relayNetwork!.outputs.name }
                ]
              : [],
            empty(buildkitImage) ? [] : [{ name: 'SAND_DOCKER_BUILDKIT_IMAGE', value: buildkitImage }],
            // The store. With storeUrl: the sqliteless database (its service keeps the lease and the replica); the
            // storage account and its replica container stay for a rollback to the file store.
            remoteStore
              ? [
                  { name: 'SAND_DB_URL', value: storeUrl }
                  { name: 'SAND_DB_TOKEN', secretRef: 'sand-db-token' }
                  { name: 'SAND_RELEASE_ACCOUNT', value: storageName }
                  { name: 'SAND_RELEASE_CONTAINER', value: releaseContainer }
                  { name: 'SAND_SESSION_FILES_ACCOUNT', value: storageName }
                  { name: 'SAND_SESSION_FILES_CONTAINER', value: sessionFilesContainer }
                ]
              // Else a SQLite file that Litestream keeps in Blob Storage (one writer, selected by a blob lease).
              : [
                  { name: 'SAND_DB', value: '${dataPath}/control.db' }
                  { name: 'SAND_REPLICA_ACCOUNT', value: storageName }
                  { name: 'SAND_RELEASE_ACCOUNT', value: storageName }
                  { name: 'SAND_RELEASE_CONTAINER', value: releaseContainer }
                  { name: 'SAND_REPLICA_CONTAINER', value: replicaContainer }
                  { name: 'SAND_REPLICA_PATH', value: replicaPath }
                  { name: 'SAND_SESSION_FILES_ACCOUNT', value: storageName }
                  { name: 'SAND_SESSION_FILES_CONTAINER', value: sessionFilesContainer }
                  { name: 'SAND_REPLICA_SYNC_INTERVAL', value: syncInterval }
                  // The read extension of Litestream reads this value when it loads.
                  { name: 'LITESTREAM_REPLICA_URL', value: 'abs://${storageName}@${replicaContainer}/${replicaPath}' }
                ]
          )
          volumeMounts: remoteStore ? [] : [{ volumeName: 'data', mountPath: dataPath }]
          probes: [
            { type: 'Startup', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 3, failureThreshold: 40 }
            { type: 'Liveness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 30 }
            // Ready: reads work. A new revision gets traffic before it is the writer, and holds the writes.
            { type: 'Readiness', httpGet: { path: '/ready', port: 8080 }, periodSeconds: 5 }
          ]
        }
      ]
      // The SQLite file is on a disk that only this copy has. SQLite locks are not reliable on a network share.
      volumes: remoteStore ? [] : [{ name: 'data', storageType: 'EmptyDir' }]
      // Time for the last sync to Blob Storage and for the release of the lease.
      terminationGracePeriodSeconds: 30
      // One copy only: two copies must not refresh the same login at the same time.
      // During a deployment, two revisions run together: the blob lease selects the writer.
      scale: {
        minReplicas: minReplicas
        maxReplicas: 1
        rules: [{ name: 'http', http: { metadata: { concurrentRequests: '50' } } }]
      }
    }
  }
}

output vaultName string = vault.name
output storageName string = storageName
output releaseContainer string = releaseContainer
output identityPrincipalId string = identity.properties.principalId
output identityClientId string = identity.properties.clientId
output azureDevOpsGitPrincipalId string = azureDevOpsGitIdentity ? adoGitIdentity!.properties.principalId : ''
output azureDevOpsGitClientId string = azureDevOpsGitIdentity ? adoGitIdentity!.properties.clientId : ''
output feedsPrincipalId string = feedsIdentity ? feedsIdentityResource!.properties.principalId : ''
output feedsClientId string = feedsIdentity ? feedsIdentityResource!.properties.clientId : ''
output environmentId string = environment.id
output url string = deployApp ? 'https://${app.properties.configuration.ingress.fqdn}' : ''
