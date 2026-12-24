import type { Diagnostic, Source } from '@rally/shared'
import { signatureAt, typesIn } from './view.ts'

// Models guess at the methods of a library, and an error only says that a guess was wrong. The private
// copy has the package installed, so the server looks up what the type really has and says it next to
// the error. That is free, while a second guess costs a repair.

// members are names used on the wrong type, to find the types that do have them.
export type Wanted = { packages: string[]; types: string[]; calls: string[]; members: string[] }
export type Declared = { name: string; owner?: string; text: string; member?: string }

const words = (name: string) =>
  name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter((w) => w.length > 2)

// The function a call error is about: the name at that place, or the one whose arguments it is in.
export function calledAt(text: string, line = 1, column = 1) {
  const lines = text.split('\n')
  const at = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1
  const own = /^([\w$]+)\s*\(/.exec(text.slice(at, at + 200))?.[1]
  if (own && !/^(?:if|for|while|switch|return|function|new)$/.test(own))
    return { name: own, argument: undefined }
  let depth = 0
  let argument = 0
  for (let i = at - 1; i >= Math.max(0, at - 1500); i--) {
    const char = text[i]
    if (')]}'.includes(char)) depth++
    else if ('([{'.includes(char)) {
      if (depth) {
        depth--
        continue
      }
      const name = char === '(' && /([\w$]+)\s*$/.exec(text.slice(Math.max(0, i - 80), i))?.[1]
      return name ? { name, argument } : undefined
    } else if (char === ',' && !depth) argument++
    else if (char === ';' && !depth) return
  }
}

// A property on a type that does not have it.
const misplaced =
  /^TS(?:2339|2551|2353|2561): (?:Property |Object literal may only specify known properties, (?:and|but) )'([\w$]+)' does not exist (?:on|in) type/
const callError =
  /^TS(?:2345|2554|2555|2739|2740|2741|2769)\b|^TS2322: Type .* is not assignable to parameter/

// Where the project declares a function, with its whole signature.
export function declaredAt(name: string, sources: Source[]) {
  const pattern = new RegExp(
    `^(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\s+|const\\s+)${name.replaceAll('$', '\\$')}\\b`,
  )
  for (const { path, text, folder } of sources) {
    if (folder || !/\.[cm]?[jt]sx?$/.test(path) || !text.includes(name)) continue
    const lines = text.split('\n')
    const n = lines.findIndex((l) => pattern.test(l))
    if (n >= 0) return { path, line: n + 1, signature: signatureAt(lines, n).replace(/^export\s+/, '') }
  }
}

// What the project's own functions really take, for calls that do not match them.
export function callHints(errors: Diagnostic[], sources: Source[]) {
  const found = new Map<string, { path: string; line: number; hint: string }>()
  for (const { path, line, column, message } of errors) {
    if (!callError.test(message) || !path || !line) continue
    const text = sources.find((f) => f.path === path && !f.folder)?.text
    const name = text && calledAt(text, line, column)?.name
    const declared = name && declaredAt(name, sources)
    if (!name || !declared || found.has(name) || !declared.signature.includes('(')) continue
    found.set(name, {
      path: declared.path,
      line: declared.line,
      hint: `${declared.path}:${declared.line} declares ${declared.signature.slice(0, 300)}. Call it that way, or change the declaration if that is what is wrong.`,
    })
  }
  return [...found.values()]
}

// Files that disagree about a type of the project, or about what one of its functions returns.
export function typeHints(errors: Diagnostic[], sources: Source[]) {
  const hints = new Set<string>()
  for (const e of errors) {
    const member = misplaced.exec(e.message)?.[1]
    if (member)
      for (const { name, path, line } of typesIn([e], sources))
        hints.add(
          `${path}:${line} declares ${name} without ${member}. Add ${member} with its type there and set it where a ${name} is created, or use a member it has.`,
        )
    if (!/^TS(?:2349|1345)\b/.test(e.message) || !e.path || !e.line) continue
    const text = sources.find((f) => f.path === e.path && !f.folder)?.text ?? ''
    const called = /^[\w$]+/.exec(text.split('\n')[e.line - 1]?.slice((e.column ?? 1) - 1) ?? '')?.[0]
    const from =
      called &&
      new RegExp(
        `\\b(?:const|let)\\s+${called.replaceAll('$', '\\$')}\\s*=\\s*(?:await\\s+)?([\\w$]+)\\(`,
      ).exec(text)?.[1]
    const declared = from && declaredAt(from, sources)
    if (declared)
      hints.add(
        `${called} is what ${from} returns. ${declared.path}:${declared.line} declares ${declared.signature.slice(0, 200)}. Make it return a function that stops and removes everything it created.`,
      )
  }
  return [...hints].slice(0, 8)
}

// The library types and methods that the errors are about.
export function wanted(errors: Diagnostic[], sources: Source[]): Wanted {
  const types = new Set<string>()
  const calls = new Set<string>()
  const members = new Set<string>()
  const packages = new Set<string>()
  const own = (name: string) =>
    sources.some((f) => new RegExp(`\\b(?:class|interface|type)\\s+${name}\\b`).test(f.text))
  for (const { path, line, column, message } of errors) {
    const text = sources.find((f) => f.path === path && !f.folder)?.text
    if (!text) continue
    const type = /^TS(?:2339|2551): Property '[\w$]+' does not exist on type '([A-Z]\w*)/.exec(
      message,
    )?.[1]
    const member = misplaced.exec(message)?.[1]
    if (member) members.add(member)
    if (type && !own(type)) types.add(type)
    else if (member && !type) {
      // Its type has no simple name, so only the types that have the member help.
    } else if (callError.test(message)) {
      const name = calledAt(text, line, column)?.name
      if (name && !declaredAt(name, sources)) calls.add(name)
    } else continue
    for (const [, name] of text.matchAll(/\bfrom\s+['"]((?:@[\w.-]+\/)?[\w][\w.-]*)[^'"]*['"]/g))
      packages.add(name)
  }
  return {
    packages: [...packages].filter((p) => !p.startsWith('node:')).slice(0, 8),
    types: [...types].slice(0, 6),
    calls: [...calls].slice(0, 6),
    members: [...members].slice(0, 6),
  }
}

// Runs in the private copy. It prints the matching declarations as JSON and changes nothing.
const script = `
const fs=require("fs"),path=require("path"),want=JSON.parse(process.argv[1]),out=[];let files=0;
const look=(file)=>{
  const text=fs.readFileSync(file,"utf8");
  const plain=(s)=>s.replace(/\\/\\*[^]*?\\*\\/|\\/\\/[^\\n]*/g,"").replace(/\\s+/g," ").trim();
  for(const name of want.types){
    if(out.some((o)=>o.name===name))continue;
    const at=text.search(new RegExp("^\\\\s*(?:export\\\\s+)?(?:default\\\\s+)?(?:declare\\\\s+)?(?:abstract\\\\s+)?(?:class|interface)\\\\s+"+name+"\\\\b","m"));
    if(at<0)continue;
    const end=text.indexOf("\\n}",at);
    out.push({name,text:plain(text.slice(at,end<0?at+40000:end+2)).slice(0,12000)});
  }
  for(const name of want.members||[]){
    const re=new RegExp("^[ \\\\t]+(?:readonly\\\\s+)?(?:(?:get|set)\\\\s+)?"+name+"\\\\??\\\\s*[:(]","gm");
    for(let m;(m=re.exec(text));){
      const owner=(text.slice(0,m.index).match(/^(?:export |default |declare |abstract )*(?:class|interface)\\s+\\w+/gm)||[]).pop();
      if(owner)out.push({member:name,name,owner:owner.split(/\\s+/).pop(),text:""});
    }
  }
  for(const name of want.calls){
    const re=new RegExp("^[ \\\\t]*(?:export\\\\s+)?(?:declare\\\\s+)?(?:static\\\\s+)?(?:function\\\\s+)?"+name+"\\\\s*(?:<[^>\\\\n]*>)?\\\\(","gm");
    for(let m;(m=re.exec(text));){
      const owner=(text.slice(0,m.index).match(/(?:class|interface)\\s+\\w+/g)||[]).pop();
      out.push({name,owner:owner&&owner.split(/\\s+/)[1],text:plain(text.slice(m.index,m.index+600)).split(";")[0].slice(0,300)});
    }
  }
};
const walk=(dir)=>{
  for(const e of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>(a.name==="examples")-(b.name==="examples"))){
    if(files>6000||out.length>60)return;
    const p=path.join(dir,e.name);
    if(e.isDirectory()){if(e.name!=="node_modules")walk(p)}
    else if(/\\.d\\.[cm]?ts$/.test(e.name)){files++;look(p)}
  }
};
for(const n of want.packages)for(const d of [n,"@types/"+n.replace(/^@/,"").replace("/","__")]){const p=path.join("node_modules",d);if(fs.existsSync(p))walk(p)}
console.log("declared:"+JSON.stringify(out));
`
  .trim()
  .replace(/\n\s*/g, '')

export const lookupCommand = (want: Wanted) => `node -e '${script}' '${JSON.stringify(want)}'`

export function readLookup(output: string): Declared[] {
  const line = output.split('\n').findLast((l) => l.startsWith('declared:'))
  try {
    const list: unknown = JSON.parse(line?.slice(9) ?? '[]')
    return Array.isArray(list)
      ? list.filter((d): d is Declared => typeof d?.name === 'string' && typeof d?.text === 'string')
      : []
  } catch {
    return []
  }
}

// The members of a class or interface: name and signature, one for each overload.
function members(text: string) {
  const found: { name: string; text: string }[] = []
  let depth = 0
  let from = text.indexOf('{') + 1
  for (let i = from; i < text.length; i++) {
    const char = text[i]
    if ('([{'.includes(char)) depth++
    else if (')]}'.includes(char) && depth) depth--
    else if ((char === ';' || char === '}') && !depth) {
      const member = text.slice(from, i).trim()
      const name = /^(?:(?:readonly|static|get|set|public|abstract|declare|override)\s+)*([\w$]+)/.exec(
        member,
      )?.[1]
      if (
        name &&
        !/^(?:private|protected|constructor)$/.test(name) &&
        !/^(?:private|protected)\b/.test(member)
      )
        found.push({ name, text: member })
      from = i + 1
    }
  }
  return found
}

// The looked up declarations as short facts for the errors they belong to.
export function libraryFacts(errors: Diagnostic[], declared: Declared[]) {
  const facts = new Map<string, string>()
  for (const { message } of errors) {
    const [, missing, type] =
      /^TS(?:2339|2551): Property '([\w$]+)' does not exist on type '([A-Z]\w*)/.exec(message) ?? []
    const found = type && declared.find((d) => d.name === type && !d.owner && /\{/.test(d.text))
    if (!found || facts.has(type + missing)) continue
    const all = members(found.text)
    const about = words(missing)
    const near = all.filter((m) =>
      words(m.name).some((w) => about.some((a) => a.slice(0, 5) === w.slice(0, 5))),
    )
    const close = [...new Set(near.map((m) => m.text))].join('; ').slice(0, 700)
    const base = /\bextends\s+(\w+)/.exec(found.text.slice(0, found.text.indexOf('{')))?.[1]
    const names = [...new Set(all.map((m) => m.name))].filter((n) => !near.some((m) => m.name === n))
    facts.set(
      type + missing,
      `${type} has no ${missing}.${close ? ' Similar members: ' + close + '.' : ''} It has: ${names
        .join(', ')
        .slice(0, close ? 300 : 900)}${base ? `, and what ${base} has` : ''}.`,
    )
  }
  // Where a misplaced property belongs. One that many types have says nothing.
  for (const name of new Set(declared.flatMap((d) => d.member ?? []))) {
    if (!errors.some((e) => misplaced.exec(e.message)?.[1] === name)) continue
    const owners = [...new Set(declared.flatMap((d) => (d.member === name ? (d.owner ?? []) : [])))]
    if (owners.length <= 4) facts.set('.' + name, `${name} belongs to ${owners.join(', ')}.`)
  }
  declared = declared.filter((d) => !d.member)
  for (const name of new Set(declared.filter((d) => d.owner || !/\{/.test(d.text)).map((d) => d.name))) {
    const all = declared.filter((d) => d.name === name)
    // Of several classes with a method of this name, the one whose parameter the error describes.
    const expected = errors.flatMap((e) => /parameter of type '(\w+)/.exec(e.message)?.[1] ?? [])
    const overloads = [...new Set(all.map((d) => d.text))]
    const texts =
      overloads.length > 3
        ? overloads.filter((text) => expected.some((type) => text.includes(type)))
        : overloads
    // A name many classes use, such as update, says nothing without knowing which one is meant.
    if (!texts.length || texts.length > 3) continue
    const owner = all.find((d) => d.owner && d.text === texts[0])?.owner
    facts.set(name, `The library declares ${owner ? owner + '.' : ''}${texts.join(' or ')}.`)
  }
  return [...facts.values()].slice(0, 8)
}
