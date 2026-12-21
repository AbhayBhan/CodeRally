import { useAzureMonitor } from '@azure/monitor-opentelemetry'
import { metrics } from '@opentelemetry/api'
import { env } from './config.ts'

// Optional Application Insights export. It must start before any meter is created.
if (env.APPLICATIONINSIGHTS_CONNECTION_STRING)
  useAzureMonitor({
    instrumentationOptions: {
      http: { enabled: false },
      mongoDb: { enabled: false },
      console: { enabled: false },
      azureSdk: { enabled: false },
    },
  })
const meter = metrics.getMeter('rally')
// HTTP metrics use route patterns, never project ids.
export const requestDuration = meter.createHistogram('http.duration', { unit: 'ms' })
export const roomConnections = meter.createCounter('room.connections')
