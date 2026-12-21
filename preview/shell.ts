import { artifact } from '@rally/shared'
const origin = import.meta.env.VITE_APP_ORIGIN
if (!origin || origin === location.origin || parent === window) throw Error('Invalid preview host')
let active: HTMLIFrameElement | undefined
let remaining = 20
function mount(port: MessagePort) {
  port.onmessage = (e) => {
    const payload = artifact.safeParse(e.data)
    if (!payload.success) return
    active?.remove()
    const frame = document.createElement('iframe')
    active = frame
    remaining = 20
    frame.title = 'Compiled application'
    frame.setAttribute('sandbox', 'allow-scripts')
    frame.referrerPolicy = 'no-referrer'
    frame.srcdoc = `<!doctype html><html><head>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; connect-src 'none'; worker-src 'none'; frame-src 'none'">
  <meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
  <body><div id="root"></div><script>
  const report = message => parent.postMessage(String(message).slice(0,1500),'*')
  addEventListener('error',e=>report(e.message+' (bundle line '+e.lineno+')'))
  addEventListener('unhandledrejection',e=>report(e.reason))
  addEventListener('message',e=>{
    if(e.source!==parent)return
    const style=document.createElement('style')
    style.textContent=e.data.css
    document.head.append(style)
    const script=document.createElement('script')
    script.textContent=e.data.js
    document.body.append(script)
  },{once:true})
  <\/script></body></html>`
    frame.addEventListener('load', () => frame.contentWindow?.postMessage(payload.data, '*'), {
      once: true,
    })
    document.body.append(frame)
  }
  window.addEventListener('message', (e) => {
    if (
      e.source === active?.contentWindow &&
      e.origin === 'null' &&
      typeof e.data === 'string' &&
      e.data.length <= 1500 &&
      remaining-- > 0
    )
      port.postMessage(e.data)
  })
  port.postMessage({ ready: true })
}
function connect(e: MessageEvent) {
  if (e.origin !== origin || e.source !== parent || e.data !== 'connect' || !e.ports[0]) return
  window.removeEventListener('message', connect)
  mount(e.ports[0])
}
window.addEventListener('message', connect)
parent.postMessage('ready', origin)
