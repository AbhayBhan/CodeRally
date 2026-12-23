import { strToU8, zipSync, type Zippable } from 'fflate'
import type { Source } from './project.ts'
import { path } from './validation.ts'

export function sourceZip(files: Source[]) {
  const entries: Zippable = Object.create(null)
  for (const file of files) {
    const name = path.parse(file.path)
    if (file.folder) entries[name + '/'] = [new Uint8Array(), { attrs: 0x10 }]
    else entries[name] = strToU8(file.text)
  }
  return zipSync(entries, { level: 1 })
}

export function sourceZipName(project: string) {
  const name = project.replace(/[<>:"/\\|?*\p{C}]/gu, '-').replace(/^[.\s]+|[.\s]+$/g, '')
  const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
  return (reserved ? '_' + name : name || 'project') + '.zip'
}
