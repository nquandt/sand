// The VNet connection of the sandbox group (docs/docker-design.md, "Slice 3 of the relay: built"): the sandboxes made
// with it (the manifest field customerVnetConnectionName) are in the subnet "sandboxes" of the relay VNet. Deployed in
// the resource group of the sandbox group (infra/control.bicep).

@description('The name of the sandbox group.')
param sandboxGroupName string

@description('The region of the sandbox group (the API requires a location).')
param location string

@description('The name of the VNet connection.')
param name string

@description('The resource ID of the subnet "sandboxes" (delegated to Microsoft.App/environments).')
param subnetId string

resource sandboxGroup 'Microsoft.App/sandboxGroups@2026-07-01' existing = {
  name: sandboxGroupName
}

// The body is the one of `aca sandboxgroup network create --vnet-subnet-id`, plus the location that the API requires
// (the first deploy of 0.21.0 failed without it).
resource connection 'Microsoft.App/sandboxGroups/vnetConnections@2026-07-01' = {
  parent: sandboxGroup
  name: name
  // The API requires a location (400 "missing required properties including: 'location'"): the region of the group.
  location: location
  properties: {
    subnetId: subnetId
  }
}

output name string = connection.name
