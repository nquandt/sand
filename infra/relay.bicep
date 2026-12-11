// The relay of the Docker tunnel (docs/docker-design.md, "Slice 3 of the relay: built"): a VNet with a subnet for the
// sandboxes and a /29 for the relay, one ACI container group with iroh-relay (private IP, port 80), and a role for the
// control plane on that group only (read, start, stop). infra/control.bicep uses this module when dockerRelay is true.

@description('The region: the region of the sandbox group (the VNet connection needs the VNet there).')
param location string

@description('The prefix of the names.')
param prefix string

@description('The address space of the VNet. The sandboxes get the first /24, the relay the first /29 of the second /24.')
param addressSpace string

@description('The login server of the registry of the deployment.')
param registryName string

@description('The relay image in the registry: iroh-relay:<version>-<digest of images/relay> (scripts/deploy-control.ts builds it once for each content).')
param image string

@secure()
@description('The master secret of the relay (the Key Vault secret relay-token). The relay gets it as the secure environment variable IROH_RELAY_ACCESS_TOKEN and checks the grant tokens of the egress rules with it.')
param relayToken string

@description('The principal ID of the identity of the control plane: it gets the role on the container group.')
param controlPrincipalId string

@description('False: the container group exists with this image; it is not deployed again (a PUT can restart it). The deploy script reads it.')
param deployGroup bool = true

var sandboxPrefix = cidrSubnet(addressSpace, 24, 0)
var relayPrefix = cidrSubnet(cidrSubnet(addressSpace, 24, 1), 29, 0)
// Azure keeps the first 4 addresses and the last address of a subnet: a /29 has 3 usable addresses (.4, .5, .6).
// cidrHost(prefix, 0) is .1, thus the indexes 3, 4 and 5.
var relayAddresses = [cidrHost(relayPrefix, 3), cidrHost(relayPrefix, 4), cidrHost(relayPrefix, 5)]
var groupName = '${prefix}-relay'
// The actions of the control plane on the relay: no create, no delete, no change.
var relayActions = [
  'Microsoft.ContainerInstance/containerGroups/read'
  'Microsoft.ContainerInstance/containerGroups/start/action'
  'Microsoft.ContainerInstance/containerGroups/stop/action'
]
var roleAcrPull = '7f951dda-4ed3-4680-a7ca-43fe172d538d'

// The sandboxes reach the relay on TCP 80 and nothing else in the VNet. The rest of the egress is the egress policy of
// each sandbox (the egress proxy of the platform).
resource sandboxNsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: '${prefix}-sandboxes-nsg'
  location: location
  properties: {
    securityRules: [
      {
        name: 'allow-relay-http'
        properties: {
          priority: 100
          direction: 'Outbound'
          access: 'Allow'
          protocol: 'Tcp'
          sourceAddressPrefix: sandboxPrefix
          sourcePortRange: '*'
          destinationAddressPrefix: relayPrefix
          destinationPortRange: '80'
        }
      }
      {
        name: 'deny-vnet'
        properties: {
          priority: 200
          direction: 'Outbound'
          access: 'Deny'
          protocol: '*'
          sourceAddressPrefix: '*'
          sourcePortRange: '*'
          destinationAddressPrefix: 'VirtualNetwork'
          destinationPortRange: '*'
        }
      }
    ]
  }
}

resource vnet 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${prefix}-vnet'
  location: location
  properties: {
    addressSpace: { addressPrefixes: [addressSpace] }
    subnets: [
      {
        name: 'sandboxes'
        properties: {
          addressPrefix: sandboxPrefix
          networkSecurityGroup: { id: sandboxNsg.id }
          delegations: [{ name: 'sandboxes', properties: { serviceName: 'Microsoft.App/environments' } }]
        }
      }
      {
        name: 'relay'
        properties: {
          addressPrefix: relayPrefix
          delegations: [{ name: 'relay', properties: { serviceName: 'Microsoft.ContainerInstance/containerGroups' } }]
        }
      }
    ]
  }
}

// The relay pulls its image with its own identity (AcrPull only): the container never gets a token of the control plane.
resource relayIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${prefix}-relay-id'
  location: location
}

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}

resource relayPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, relayIdentity.id, roleAcrPull)
  scope: registry
  properties: {
    principalId: relayIdentity.properties.principalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleAcrPull)
  }
}

resource group 'Microsoft.ContainerInstance/containerGroups@2025-09-01' = if (deployGroup) {
  name: groupName
  location: location
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: { '${relayIdentity.id}': {} }
  }
  dependsOn: [relayPull]
  properties: {
    osType: 'Linux'
    sku: 'Standard'
    // OnFailure: the supervisor of the image (images/relay/relay-supervise) exits 0 after 10 minutes with no client
    // connection, and the group then stops (no billing) until the control plane sends the action start; a crash
    // (an exit that is not 0) restarts it. A change of the restart policy needs a delete of the group: the deploy
    // script does it (scripts/deployment-config.ts, relayGroupPlan).
    restartPolicy: 'OnFailure'
    subnetIds: [{ id: resourceId('Microsoft.Network/virtualNetworks/subnets', vnet.name, 'relay') }]
    ipAddress: {
      type: 'Private'
      ports: [{ port: 80, protocol: 'TCP' }]
    }
    imageRegistryCredentials: [{ server: registry.properties.loginServer, identity: relayIdentity.id }]
    containers: [
      {
        name: 'relay'
        properties: {
          image: image
          ports: [{ port: 80, protocol: 'TCP' }]
          resources: { requests: { cpu: 1, memoryInGB: json('1.0') } }
          environmentVariables: [{ name: 'IROH_RELAY_ACCESS_TOKEN', secureValue: relayToken }]
        }
      }
    ]
  }
}

resource groupRef 'Microsoft.ContainerInstance/containerGroups@2025-09-01' existing = {
  name: groupName
}

resource operatorRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, prefix, 'sand-relay-operator')
  properties: {
    roleName: 'Sand relay operator (${prefix}, ${resourceGroup().name})'
    description: 'Read, start and stop the relay container group of a Sand deployment. No create, no delete, no change.'
    type: 'CustomRole'
    permissions: [{ actions: relayActions, notActions: [] }]
    assignableScopes: [resourceGroup().id]
  }
}

resource operator 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(resourceGroup().id, groupName, controlPrincipalId, 'sand-relay-operator')
  scope: groupRef
  dependsOn: [group]
  properties: {
    principalId: controlPrincipalId
    principalType: 'ServicePrincipal'
    roleDefinitionId: operatorRole.id
  }
}

output groupId string = groupRef.id
output sandboxSubnetId string = resourceId('Microsoft.Network/virtualNetworks/subnets', vnet.name, 'sandboxes')
output addresses array = relayAddresses
output url string = 'http://${relayAddresses[0]}'
