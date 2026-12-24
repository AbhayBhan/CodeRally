@allowed(['dev','prod'])
param stage string
param location string = resourceGroup().location
param previewLocation string = 'westus2'

var suffix = uniqueString(resourceGroup().id, stage)
var prefix = 'rally-${stage}'
resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
 name: '${prefix}-logs'
 location: location
 properties: {
  retentionInDays: 30
  sku: { name: 'PerGB2018' }
 }
}
resource insights 'Microsoft.Insights/components@2020-02-02' = {
 name: '${prefix}-insights'
 location: location
 kind: 'web'
 properties: {
  Application_Type: 'web'
  WorkspaceResourceId: logs.id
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
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
 name: 'rally${stage}${suffix}'
 location: location
 sku: { name: 'Basic' }
 properties: {
  adminUserEnabled: false
 }
}
resource pull 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
 name: '${prefix}-pull'
 location: location
}
resource imageReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
 name: guid(registry.id, pull.id, 'pull-images')
 scope: registry
 properties: {
  principalId: pull.properties.principalId
  principalType: 'ServicePrincipal'
  roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions','7f951dda-4ed3-4680-a7ca-43fe172d538d')
 }
}
resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
 name: '${prefix}-app'
 location: location
}
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
 name: 'cr-${stage}-${suffix}'
 location: location
 properties: {
  tenantId: tenant().tenantId
  sku: {
   family: 'A'
   name: 'standard'
  }
  enableRbacAuthorization: true
  enablePurgeProtection: true
  softDeleteRetentionInDays: 30
 }
}
resource secretsReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
 name: guid(vault.id, identity.id, 'read-secrets')
 scope: vault
 properties: {
  principalId: identity.properties.principalId
  principalType: 'ServicePrincipal'
  roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions','4633458b-17de-408a-b874-0445c86b69e6')
 }
}
resource shell 'Microsoft.Web/staticSites@2023-12-01' = {
 name: '${prefix}-preview'
 location: previewLocation
 sku: {
  name: 'Standard'
  tier: 'Standard'
 }
 properties: {
  allowConfigFileUpdates: true
 }
}
output registryHost string = registry.properties.loginServer
output vaultName string = vault.name
output previewOrigin string = 'https://${shell.properties.defaultHostname}'
output appOrigin string = 'https://${prefix}.${environment.properties.defaultDomain}'

