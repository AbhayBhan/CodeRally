@allowed(['dev','prod'])
param stage string
param location string = resourceGroup().location
param previewLocation string = 'westus2'
param modelLocation string = location
param modelName string
param modelVersion string
param deploymentName string
param deploymentSku string = 'GlobalStandard'
param modelCapacity int
param alertEmail string
param dailyTokenAlert int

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
resource model 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
 name: '${prefix}-${suffix}'
 location: modelLocation
 kind: 'OpenAI'
 sku: { name: 'S0' }
 properties: {
  customSubDomainName: '${prefix}-${suffix}'
  publicNetworkAccess: 'Enabled'
 }
}
resource deployment 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
 parent: model
 name: deploymentName
 sku: {
  name: deploymentSku
  capacity: modelCapacity
 }
 properties: {
  model: {
   format: 'OpenAI'
   name: modelName
   version: modelVersion
  }
 }
}
resource contact 'Microsoft.Insights/actionGroups@2023-01-01' = {
 name: '${prefix}-operators'
 location: 'global'
 properties: {
  groupShortName: 'cr-${stage}'
  enabled: true
  emailReceivers: [
   {
    name: 'Operator'
    emailAddress: alertEmail
   }
  ]
 }
}
resource alert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
 name: '${prefix}-token-usage'
 location: 'global'
 properties: {
  description: 'High rolling 24 hour Azure OpenAI usage'
  severity: 2
  enabled: true
  scopes: [model.id]
  evaluationFrequency: 'PT1H'
  windowSize: 'P1D'
  criteria: {
   'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
   allOf: [
    {
     criterionType: 'StaticThresholdCriterion'
     name: 'TotalTokens'
     metricNamespace: 'Microsoft.CognitiveServices/accounts'
     metricName: 'TokenTransaction'
     operator: 'GreaterThan'
     threshold: dailyTokenAlert
     timeAggregation: 'Total'
    }
   ]
  }
  actions: [{ actionGroupId: contact.id }]
 }
}
output registryHost string = registry.properties.loginServer
output vaultName string = vault.name
output modelEndpoint string = model.properties.endpoint
output previewOrigin string = 'https://${shell.properties.defaultHostname}'
output appOrigin string = 'https://${prefix}.${environment.properties.defaultDomain}'

