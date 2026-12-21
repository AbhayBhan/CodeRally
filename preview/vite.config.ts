import { defineConfig, loadEnv } from 'vite'
import { fileURLToPath } from 'node:url'
const envDir = fileURLToPath(new URL('../', import.meta.url))
export default defineConfig(({ mode }) => {
  const origin = loadEnv(mode, envDir, 'VITE_').VITE_APP_ORIGIN
  if (!origin || new URL(origin).origin !== origin)
    throw Error('Set VITE_APP_ORIGIN to the workspace origin')
  const headers = {
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Content-Security-Policy':
      "default-src 'none'; frame-ancestors " +
      origin +
      "; frame-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'",
  }
  return {
    envDir,
    server: { host: '127.0.0.1', headers: { 'Referrer-Policy': 'no-referrer' } },
    plugins: [
      {
        name: 'preview-headers',
        generateBundle() {
          this.emitFile({
            type: 'asset',
            fileName: 'staticwebapp.config.json',
            source: JSON.stringify({ globalHeaders: headers }),
          })
        },
      },
    ],
  }
})
