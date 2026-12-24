import { z } from 'zod'
import { lookScript } from './look.ts'

// The webview proxy adds this script to the running app's HTML pages, so errors in a member's
// browser reach Rally and the Webview panel. It runs before the app's own scripts and only
// observes: uncaught errors, unhandled rejections, console.error, failed resources and server
// errors from fetch. Reports go to the same private preview origin and to the editor window. The
// editor can also ask it for a picture of the page.
export const reporterPath = '/__rally/reporter.js'
export const reportPath = '/__rally/report'

export function reporterScript(appOrigin: string) {
  return `(() => {
  if (window.__rallyReporter) return
  window.__rallyReporter = true
  const seen = new Set()
  const problems = []
  let sent = 0
  const text = (v) => {
    try {
      if (v instanceof Error) return v.stack || v.name + ': ' + v.message
      return typeof v === 'string' ? v : JSON.stringify(v) ?? String(v)
    } catch {
      return String(v)
    }
  }
  const local = (url) => String(url || '').replace(location.origin, '')
  function report(kind, message, extra) {
    message = String(message || 'Unknown error').slice(0, 2000)
    if (seen.has(kind + message) || sent >= 30) return
    seen.add(kind + message)
    sent++
    const problem = Object.assign({ kind, message, page: location.pathname + location.search }, extra)
    problems.push(problem)
    try {
      if (parent !== window) parent.postMessage({ rally: 'problem', problem }, ${JSON.stringify(appOrigin)})
    } catch {}
    try {
      const body = new Blob([JSON.stringify(problem)], { type: 'application/json' })
      if (!navigator.sendBeacon('${reportPath}', body))
        fetch('${reportPath}', { method: 'POST', body, keepalive: true }).catch(() => {})
    } catch {}
  }
  addEventListener('error', (e) => {
    const el = e.target
    if (el && el !== window && (el.src || el.href)) {
      report('resource', 'Failed to load ' + local(el.src || el.href))
      return
    }
    // Some errors reach the window without their own words.
    const own = e.error && e.error.message
    const message = own && !String(e.message).includes(own) ? 'Uncaught ' + e.error.name + ': ' + own : e.message
    report('error', message || text(e.error), {
      source: e.filename ? local(e.filename) + ':' + e.lineno + ':' + e.colno : undefined,
      stack: e.error && e.error.stack ? String(e.error.stack).slice(0, 2000) : undefined,
    })
  }, true)
  addEventListener('unhandledrejection', (e) => {
    report('rejection', 'Unhandled rejection: ' + text(e.reason), {
      stack: e.reason && e.reason.stack ? String(e.reason.stack).slice(0, 2000) : undefined,
    })
  })
  const error = console.error
  console.error = function (...args) {
    try {
      report('console', args.map(text).join(' '))
    } catch {}
    return error.apply(this, args)
  }
  const request = window.fetch
  if (request)
    window.fetch = function (input, init) {
      const method = (init && init.method) || (input && input.method) || 'GET'
      const url = local(typeof input === 'string' || input instanceof URL ? input : input && input.url)
      return request.apply(this, arguments).then((res) => {
        if (res.status >= 500) report('network', method.toUpperCase() + ' ' + url + ' returned ' + res.status)
        return res
      })
    }
${lookScript(appOrigin)}
})()
`
}

// Inserts the reporter as the first script in the page, so it sees errors from the app's scripts.
export function inject(html: string) {
  const tag = `<script src="${reporterPath}"></script>`
  const head = /<head(\s[^>]*)?>/i.exec(html)
  if (head)
    return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length)
  const root = /<html(\s[^>]*)?>/i.exec(html)
  if (root)
    return html.slice(0, root.index + root[0].length) + tag + html.slice(root.index + root[0].length)
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)
  return doctype ? doctype[0] + tag + html.slice(doctype[0].length) : tag + html
}

const short = (max: number) => z.string().max(max)
export const problemReport = z.object({
  kind: z.enum(['error', 'rejection', 'console', 'resource', 'network']),
  message: z
    .string()
    .min(1)
    .transform((s) => s.slice(0, 2000)),
  source: short(600).optional(),
  stack: z
    .string()
    .transform((s) => s.slice(0, 2000))
    .optional(),
  page: short(600).optional(),
})
