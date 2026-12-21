import { defineConfig } from '@playwright/test'
export default defineConfig({
  testDir: './tests/browser',
  workers: 1,
  timeout: 120000,
  expect: { timeout: 20000 },
  use: {
    baseURL: process.env.E2E_ORIGIN ?? 'http://localhost:5173',
    browserName: 'chromium',
    channel: process.env.E2E_CHANNEL,
    viewport: { width: 1440, height: 950 },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
})
