// Prints a Caddy header block from the preview build's staticwebapp.config.json, so the VM serves
// the preview shell with exactly the headers preview/vite.config.ts defines.
//   node preview-headers.mjs preview/dist/staticwebapp.config.json
import { readFileSync } from 'node:fs'

const { globalHeaders } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
if (!globalHeaders?.['Content-Security-Policy']) throw Error('No preview headers found')
const quote = (value) => '"' + String(value).replace(/[\\"]/g, '\\$&') + '"'
console.log('header {')
for (const [name, value] of Object.entries(globalHeaders)) console.log('\t' + name + ' ' + quote(value))
console.log('}')
