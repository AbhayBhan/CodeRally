@allowed(['dev','prod'])
param stage string
param location string = resourceGroup().location
param appImage string
param compilerImage string
param bedrockRegion string = 'ap-south-1'
@description('Models to offer, the default first. Empty offers all of them.')
param models array = []
param paused bool = false
param dailyRequests int
param dailyAccountTokens int
param dailyGlobalTokens int

var prefix = 'rally-${stage}'
var suffix = uniqueString(resourceGroup().id, stage)
resource environment 'Microsoft.App/managedEnvironments@2024-03-01' existing = {
 name: '${prefix}-env'
}
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
 name: 'rally${stage}${suffix}'
}
resource pull 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
 name: '${prefix}-pull'
}
var registries = [
 {
  server: registry.properties.loginServer
  identity: pull.id
 }
]
resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' existing = {
 name: '${prefix}-app'
}
resource insights 'Microsoft.Insights/components@2020-02-02' existing = {
 name: '${prefix}-insights'
}
resource vault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
 name: 'cr-${stage}-${suffix}'
}
resource shell 'Microsoft.Web/staticSites@2023-12-01' existing = {
 name: '${prefix}-preview'
}
resource compiler 'Microsoft.App/containerApps@2024-03-01' = {
 name: '${prefix}-compiler'
 location: location
 identity: {
  type: 'UserAssigned'
  userAssignedIdentities: {
   '${pull.id}': {}
  }
 }
 properties: {
  managedEnvironmentId: environment.id
  configuration: {
   activeRevisionsMode: 'Single'
   registries: registries
   ingress: {
    external: false
    targetPort: 4000
    allowInsecure: false
   }
  }
  template: {
   containers: [
    {
     name: 'compiler'
     image: compilerImage
     resources: {
      cpu: json('0.5')
      memory: '1Gi'
     }
    }
   ]
   scale: {
    minReplicas: stage == 'prod' ? 1 : 0
    maxReplicas: 3
   }
  }
 }
}
var secrets = [
 'mongo-uri'
 'model-key'
]
resource app 'Microsoft.App/containerApps@2024-03-01' = {
 name: prefix
 location: location
 identity: {
  type: 'UserAssigned'
  userAssignedIdentities: {
   '${identity.id}': {}
   '${pull.id}': {}
  }
 }
 properties: {
  managedEnvironmentId: environment.id
  configuration: {
   activeRevisionsMode: 'Single'
   registries: registries
   ingress: {
    external: true
    targetPort: 3000
    transport: 'auto'
    allowInsecure: false
   }
   secrets: [for name in secrets: {
    name: name
    keyVaultUrl: '${vault.properties.vaultUri}secrets/${name}'
    identity: identity.id
   }]
  }
  template: {
   containers: [
    {
     name: 'app'
     image: appImage
     resources: {
      cpu: 1
      memory: '2Gi'
     }
     env: [
      {
        name: 'APP_ORIGIN'
        value: 'https://${prefix}.${environment.properties.defaultDomain}'
      }
      {
        name: 'PREVIEW_ORIGIN'
        value: 'https://${shell.properties.defaultHostname}'
      }
      {
        name: 'COMPILER_URL'
        value: 'https://${compiler.properties.configuration.ingress.fqdn}'
      }
      {
        name: 'MONGODB_URI'
        secretRef: 'mongo-uri'
      }
      {
        name: 'MONGODB_DB'
        value: 'rally_${stage}'
      }
      {
        name: 'BEDROCK_API_KEY'
        secretRef: 'model-key'
      }
      {
        name: 'BEDROCK_REGION'
        value: bedrockRegion
      }
      {
        name: 'AI_MODELS'
        value: empty(models) ? 'minimax-m2.5,glm-5,qwen3-coder-next,qwen3-coder-30b,devstral-2' : join(models, ',')
      }
      {
        name: 'AI_PAUSED'
        value: string(paused)
      }
      {
        name: 'AI_USER_REQUESTS'
        value: string(dailyRequests)
      }
      {
        name: 'AI_USER_TOKENS'
        value: string(dailyAccountTokens)
      }
      {
        name: 'AI_GLOBAL_TOKENS'
        value: string(dailyGlobalTokens)
      }
      {
        name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
        value: insights.properties.ConnectionString
      }
     ]
    }
   ]
   scale: {
    minReplicas: 1
    maxReplicas: 1
   }
  }
 }
}

