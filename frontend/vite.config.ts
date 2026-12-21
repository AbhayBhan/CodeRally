import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
export default defineConfig(({ command, mode }) => {
  const demo = command === 'serve' && mode === 'demo'
  return {
    plugins: [react()],
    server: {
      strictPort: true,
      proxy: demo ? undefined : { '/api': { target: 'http://127.0.0.1:3000', ws: true } },
    },
    resolve: {
      // The demo swaps the API and the live project for in-memory versions.
      alias: demo
        ? [
            {
              find: /^(?:\.{1,2}\/)+services\/api$/,
              replacement: fileURLToPath(new URL('./src/demo/api.ts', import.meta.url)),
            },
            {
              find: /^(?:\.{1,2}\/)+services\/live$/,
              replacement: fileURLToPath(new URL('./src/demo/live.ts', import.meta.url)),
            },
          ]
        : [],
      dedupe: ['yjs', 'monaco-editor', 'react', 'react-dom'],
    },
    worker: { format: 'es' },
  }
})
