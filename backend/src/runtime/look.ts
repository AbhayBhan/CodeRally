// The part of the page script that lets Rally look at the running app. When the editor asks, the page
// takes a picture of itself and returns it with its visible text and errors. The picture is made in the
// member's browser because the server has no browser and too little memory for one.
//
// It runs inside the reporter's function, before the app's own scripts, and shares its problems list.
export const lookScript = (appOrigin: string) => String.raw`
  // A WebGL canvas reads back empty after each frame unless it keeps its picture.
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (type, options) {
    return /webgl/.test(type)
      ? getContext.call(this, type, Object.assign({}, options, { preserveDrawingBuffer: true }))
      : getContext.apply(this, arguments)
  }
  // Three.js announces its renderers to developer tools. That tells what a scene really holds.
  const renderers = []
  if (!window.__THREE_DEVTOOLS__) {
    window.__THREE_DEVTOOLS__ = new EventTarget()
    window.__THREE_DEVTOOLS__.addEventListener('observe', (e) => {
      if (e.detail && typeof e.detail.render === 'function') renderers.push(e.detail)
    })
  }
  const wait = (ms) => new Promise((done) => setTimeout(done, ms))
  const within = (promise, ms) => Promise.race([promise, wait(ms).then(() => Promise.reject(Error('late')))])
  const pageText = () => (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').trim()

  // Gives the page time to load its data and draw.
  async function settled() {
    const start = performance.now()
    const since = () => performance.now() - start
    while (document.readyState !== 'complete' && since() < 10000) await wait(100)
    await wait(2500)
    while (since() < 9000 && (!document.querySelector('canvas') && !pageText() || /\bloading\b/i.test(pageText())))
      await wait(300)
  }

  // Everything an image needs has to be inside it, so outside files become data addresses.
  const files = new Map()
  let carried = 0
  function asData(url) {
    if (!files.has(url))
      files.set(url, (async () => {
        if (files.size > 40 || carried > 3e6) return
        const blob = await within(request(url).then((r) => (r.ok ? r.blob() : undefined)), 3000)
        if (!blob || blob.size > 1e6) return
        carried += blob.size
        return new Promise((done) => {
          const reader = new FileReader()
          reader.onload = () => done(reader.result)
          reader.onerror = () => done()
          reader.readAsDataURL(blob)
        })
      })().catch(() => {}))
    return files.get(url)
  }
  async function carry(css, base) {
    const found = Array.from(css.matchAll(/url\(\s*(["']?)(?!data:|#)([^"')]+)\1\s*\)/g))
    const swaps = await Promise.all(found.map(async (m) => {
      try {
        return [m[0], await asData(new URL(m[2], base).href)]
      } catch {
        return [m[0]]
      }
    }))
    for (const [from, to] of swaps) if (to) css = css.replaceAll(from, 'url("' + to + '")')
    return css
  }
  async function styles(sheet) {
    if (sheet.disabled) return ''
    const base = sheet.href || document.baseURI
    let text = ''
    try {
      for (const rule of sheet.cssRules)
        text += rule.styleSheet ? await styles(rule.styleSheet) : rule.cssText + '\n'
    } catch {
      text = sheet.href ? await within(request(sheet.href).then((r) => r.text()), 3000).catch(() => '') : ''
    }
    text = await carry(text, base)
    const media = sheet.media && sheet.media.mediaText
    return media ? '@media ' + media + '{' + text + '}' : text
  }

  function flat(el, width, height) {
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.min(2000, Math.round(width)))
    c.height = Math.max(1, Math.min(2000, Math.round(height)))
    getContext.call(c, '2d').drawImage(el, 0, 0, c.width, c.height)
    return c.toDataURL('image/webp', 0.85)
  }

  // An SVG image of a copy of the page, with its styles inside. No script runs in it.
  async function drawn(width, height) {
    const root = document.documentElement
    const copy = root.cloneNode(true)
    const from = [root, ...root.querySelectorAll("*")]
    const to = [copy, ...copy.querySelectorAll("*")]
    const moving = new Set(document.getAnimations ? document.getAnimations().map((a) => a.effect && a.effect.target) : [])
    const work = from.map(async (el, i) => {
      const twin = to[i]
      if (/^(SCRIPT|STYLE|LINK|NOSCRIPT|IFRAME|TEMPLATE|META|BASE)$/i.test(el.tagName)) return twin.remove()
      // An animation starts over in a copy, so keep where it is now.
      if (moving.has(el)) {
        const now = getComputedStyle(el)
        for (const key of ['opacity', 'transform', 'visibility', 'filter']) twin.style[key] = now[key]
      }
      if (el !== root && el.scrollTop > 0 && twin.firstElementChild)
        twin.firstElementChild.style.marginTop = -el.scrollTop + 'px'
      if (el instanceof HTMLInputElement) {
        twin.setAttribute('value', el.type === 'password' ? '••••' : el.value)
        el.checked ? twin.setAttribute('checked', '') : twin.removeAttribute('checked')
      } else if (el instanceof HTMLTextAreaElement) twin.textContent = el.value
      else if (el instanceof HTMLOptionElement) {
        el.selected ? twin.setAttribute('selected', '') : twin.removeAttribute('selected')
      } else if (el instanceof HTMLCanvasElement || el instanceof HTMLVideoElement || el instanceof HTMLImageElement) {
        const box = el.getBoundingClientRect()
        const image = document.createElement('img')
        for (const { name, value } of el.attributes)
          if (!/^(src|srcset|sizes|loading|width|height)$/.test(name)) image.setAttribute(name, value)
        const size = getComputedStyle(el)
        image.style.width = size.width
        image.style.height = size.height
        if (size.display === 'inline' && !(el instanceof HTMLImageElement)) image.style.display = 'inline-block'
        try {
          if (box.width && box.height) image.src = flat(el, box.width, box.height)
        } catch {
          image.style.background = '#bbb'
        }
        // An image that did not load stays broken in the picture.
        if (el instanceof HTMLImageElement && el.complete && !el.naturalWidth) image.removeAttribute('src')
        twin.replaceWith(image)
      }
      const inline = twin.getAttribute('style')
      if (inline && inline.includes('url(')) twin.setAttribute('style', await carry(inline, document.baseURI))
    })
    await Promise.all(work)
    let css = ''
    for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) css += await styles(sheet)
    // The picture is drawn with the browser's default colors, so settle which scheme applies.
    const dark = matchMedia('(prefers-color-scheme: dark)').matches
    css = css
      .replace(/\(prefers-color-scheme:\s*dark\)/g, dark ? '(min-width: 0)' : '(max-width: 0)')
      .replace(/\(prefers-color-scheme:\s*light\)/g, dark ? '(max-width: 0)' : '(min-width: 0)')
    const style = document.createElement('style')
    style.textContent = css + '\n*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}'
    ;(copy.querySelector('head') || copy).append(style)
    const own = getComputedStyle(root)
    if (/dark/.test(own.colorScheme)) copy.style.colorScheme = dark || !/light/.test(own.colorScheme) ? 'dark' : 'light'
    if (scrollY) copy.style.marginTop = -scrollY + 'px'
    const html = new XMLSerializer().serializeToString(copy).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    if (html.length > 12e6) throw Error('page too large')
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '" style="font-size:' + own.fontSize + '"><foreignObject width="100%" height="100%">' + html + '</foreignObject></svg>'
    const image = new Image()
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    await within(image.decode(), 8000)
    return image
  }

  async function picture() {
    const width = innerWidth, height = innerHeight
    if (!width || !height) return
    const scale = Math.min(1, 1024 / Math.max(width, height))
    const out = document.createElement('canvas')
    out.width = Math.round(width * scale)
    out.height = Math.round(height * scale)
    const c = getContext.call(out, '2d')
    const seen = [document.body, document.documentElement].map((el) => el && getComputedStyle(el).backgroundColor)
    c.fillStyle = seen.find((color) => color && !/^(transparent|rgba\(.*, 0\))$/.test(color)) || '#fff'
    c.fillRect(0, 0, out.width, out.height)
    try {
      c.drawImage(await drawn(width, height), 0, 0, out.width, out.height)
      return out.toDataURL('image/jpeg', 0.75)
    } catch {
      // Without the page around them, the canvases alone still show a game.
      const canvases = Array.from(document.querySelectorAll('canvas'))
      if (!canvases.length) return
      for (const el of canvases) {
        const box = el.getBoundingClientRect()
        try {
          c.drawImage(el, box.left * scale, box.top * scale, box.width * scale, box.height * scale)
        } catch {}
      }
      return out.toDataURL('image/jpeg', 0.75)
    }
  }

  // A page that is mostly one canvas is a game or a scene. Pressing anything on other pages could
  // change the project's shared data.
  function stage() {
    return Array.from(document.querySelectorAll('canvas')).find((el) => {
      const box = el.getBoundingClientRect()
      const w = Math.min(innerWidth, box.right) - Math.max(0, box.left)
      const h = Math.min(innerHeight, box.bottom) - Math.max(0, box.top)
      return w > 0 && h > 0 && w * h >= innerWidth * innerHeight * 0.5
    })
  }
  const codes = { ArrowUp: 38, KeyW: 87, Enter: 13, Space: 32 }
  const names = { KeyW: 'w', Space: ' ' }
  function key(type, code) {
    const target = document.activeElement || document.body
    target.dispatchEvent(new KeyboardEvent(type, {
      key: names[code] || code, code, keyCode: codes[code], which: codes[code], bubbles: true, cancelable: true,
    }))
  }
  const startButton = () =>
    Array.from(document.querySelectorAll('button, [role="button"]')).find(
      (el) => el.getClientRects().length && /\b(start|play|begin|race|drive|go|launch|enter|continue|resume)\b/i.test(el.innerText),
    )
  // The scene and camera of the next frame that Three.js draws.
  async function frame() {
    const renderer = renderers.at(-1)
    if (!renderer) return
    const render = renderer.render
    let last
    renderer.render = function (scene, camera) {
      if (!last || !camera.isOrthographicCamera) last = { scene, camera }
      return render.apply(this, arguments)
    }
    await wait(400)
    renderer.render = render
    return last
  }
  const placeOf = (camera) => Array.from(camera.matrixWorld.elements).slice(12, 15)
  // Gets past a start screen and goes forward for a moment.
  let moved
  async function play(canvas, look) {
    const start = startButton()
    if (start) start.click()
    else {
      const at = { clientX: innerWidth / 2, clientY: innerHeight / 2, bubbles: true, cancelable: true }
      const target = document.elementFromPoint(at.clientX, at.clientY) || canvas
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
        target.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, at))
      for (const code of ['Enter', 'Space']) {
        key('keydown', code)
        await wait(60)
        key('keyup', code)
      }
    }
    await wait(700)
    const before = await frame()
    const from = before && placeOf(before.camera)
    for (const code of ['ArrowUp', 'KeyW']) key('keydown', code)
    await wait(3000)
    const after = await frame()
    if (from && after) moved = Math.hypot(...placeOf(after.camera).map((v, i) => v - from[i]))
    const shot = await look()
    for (const code of ['ArrowUp', 'KeyW']) key('keyup', code)
    return shot
  }

  // Where the project's own code was when an error came, with that line. An error inside a library says
  // nothing about the call that caused it, and line numbers here are those of the built file.
  async function origins(problem) {
    const frames = Array.from(String(problem.stack || '').matchAll(/(?:at (?:async |new )?([\w$.]+) \()?(https?:\/\/[^\s)]+?):(\d+):\d+/g))
      .filter(([, , url]) => url.startsWith(location.origin + '/') && !/\/(node_modules|@[\w-]+)\//.test(url))
    const lines = await Promise.all(frames.slice(0, 3).map(async ([, name, url, line]) => {
      const file = new URL(url).pathname.slice(1)
      const code = await within(request(url).then((r) => r.text()), 3000).catch(() => '')
      return '  in ' + (name ? name + ', ' : '') + file + ': ' + (code.split('\n')[line - 1] || '').trim().slice(0, 160)
    }))
    return Array.from(new Set(lines)).join('\n')
  }

  // What lies over the canvas, and whether the canvas itself shows anything.
  function surface(canvas) {
    const lines = []
    const all = document.createElement('style')
    all.textContent = '*{pointer-events:auto!important}'
    document.head.append(all)
    const stack = document.elementsFromPoint(innerWidth / 2, innerHeight / 2)
    all.remove()
    const above = stack.slice(0, Math.max(0, stack.indexOf(canvas)))
    if (!stack.includes(canvas)) lines.push('The canvas is not at the middle of the window.')
    const large = Array.from(document.querySelectorAll('canvas'))
      .map((el) => el.getBoundingClientRect())
      .filter((box) => box.width * box.height >= innerWidth * innerHeight * 0.5)
    if (large.length > 1)
      lines.push('The page holds ' + large.length + ' large canvases, ' + large.map((box) => Math.round(box.top)).join(', ') +
        ' pixels from the top. The app started more than once and did not remove the canvas and loop of the first start, as when an effect returns no cleanup under StrictMode. The first canvas may be dead and hide the living one.')
    for (const el of above.filter((el) => el.tagName !== 'CANVAS').slice(-4)) {
      const style = getComputedStyle(el)
      const box = el.getBoundingClientRect()
      const clear = /^(transparent|rgba\(.*, 0\))$/.test(style.backgroundColor) && style.backgroundImage === 'none'
      if (clear || Number(style.opacity) < 0.05) continue
      lines.push('Over the canvas lies ' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
        Array.from(el.classList).map((c) => '.' + c).join('').slice(0, 80) + ', ' + Math.round(box.width) + ' by ' + Math.round(box.height) +
        ' of ' + innerWidth + ' by ' + innerHeight + ', background ' + style.backgroundColor +
        (el.innerText ? ', text "' + el.innerText.replace(/\s+/g, ' ').trim().slice(0, 60) + '"' : '') + '.')
    }
    try {
      const small = document.createElement('canvas')
      small.width = 32
      small.height = 18
      const c = getContext.call(small, '2d')
      c.drawImage(canvas, 0, 0, 32, 18)
      const { data } = c.getImageData(0, 0, 32, 18)
      const colors = new Set()
      const sum = [0, 0, 0]
      for (let i = 0; i < data.length; i += 4) {
        colors.add([0, 1, 2].map((k) => data[i + k] >> 4).join())
        for (const k of [0, 1, 2]) sum[k] += data[i + k]
      }
      const average = '#' + sum.map((v) => Math.round(v / 576).toString(16).padStart(2, '0')).join('')
      lines.push(colors.size < 4 ? 'The canvas itself is one flat color, about ' + average + '.' : 'The canvas itself shows a picture of ' + colors.size + ' different shades, on average ' + average + '.')
    } catch {}
    return lines.join('\n')
  }

  // What a Three.js scene holds, in words: a picture shows that a road is missing, this shows why.
  async function contents() {
    const renderer = renderers.at(-1)
    if (!renderer) return
    const last = await frame()
    if (!last) return 'Three.js has a renderer, but nothing calls render.'
    const { scene, camera } = last
    const n = (v) => Math.round(v * 10) / 10
    const move = (m, [x, y, z]) => [0, 1, 2, 3].map((i) => m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12])
    const c = camera.matrixWorld.elements
    const eye = [c[12], c[13], c[14]]
    const info = renderer.info && renderer.info.render
    const lines = ['Camera at (' + eye.map(n).join(', ') + '), looking along (' + [-c[8], -c[9], -c[10]].map(n).join(', ') + ').' +
      (camera.far ? ' It draws what is ' + n(camera.near) + ' to ' + n(camera.far) + ' away.' : '') +
      (info ? ' The last frame had ' + info.triangles + ' triangles.' : '')]
    const lights = []
    const found = []
    scene.traverse((o) => {
      if (o.isLight) lights.push(o.type + ' ' + n(o.intensity))
      const at = o.isMesh && o.geometry && o.geometry.attributes && o.geometry.attributes.position
      if (!at || !at.count) return
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox()
      const { min, max } = o.geometry.boundingBox
      const m = o.matrixWorld.elements
      const corners = [min.x, max.x].flatMap((x) => [min.y, max.y].flatMap((y) => [min.z, max.z].map((z) => move(m, [x, y, z]))))
      const low = [0, 1, 2].map((i) => Math.min(...corners.map((p) => p[i])))
      const high = [0, 1, 2].map((i) => Math.max(...corners.map((p) => p[i])))
      const material = Array.isArray(o.material) ? o.material[0] : o.material
      let shown = true
      for (let p = o; p; p = p.parent) shown = shown && p.visible
      const notes = []
      if (low.some((v) => !Number.isFinite(v))) notes.push('has positions that are not numbers')
      if (!shown) notes.push('visible is false')
      if (o.isInstancedMesh) notes.push(o.count + ' instances')
      if (material && material.transparent && material.opacity < 0.1) notes.push('fully transparent')
      if (!o.isInstancedMesh && [0, 1, 2].every((i) => low[i] <= eye[i] && eye[i] <= high[i])) notes.push('the camera is inside it')
      // Triangles seen from behind are not drawn.
      if (material && material.side === 0 && !o.isInstancedMesh) {
        const index = o.geometry.index
        const total = Math.floor((index ? index.count : at.count) / 3)
        let front = 0, sampled = 0
        for (let t = 0; t < total; t += Math.max(1, Math.floor(total / 60))) {
          const [a, b, d] = [0, 1, 2].map((k) => {
            const i = index ? index.getX(t * 3 + k) : t * 3 + k
            return move(m, [at.getX(i), at.getY(i), at.getZ(i)])
          })
          const u = [0, 1, 2].map((i) => b[i] - a[i]), v = [0, 1, 2].map((i) => d[i] - a[i])
          const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
          sampled++
          if (normal[0] * (eye[0] - a[0]) + normal[1] * (eye[1] - a[1]) + normal[2] * (eye[2] - a[2]) > 0) front++
        }
        if (sampled && front / sampled < 0.1)
          notes.push('none of its triangles face the camera, so it is not drawn from here: their corners run the wrong way round')
      }
      const color = material && material.color ? ' #' + material.color.getHexString() : ''
      found.push({
        size: Math.hypot(...[0, 1, 2].map((i) => high[i] - low[i])),
        text: '- ' + (o.name || (o.parent && o.parent.name) || o.geometry.type) + color + ': x ' + n(low[0]) + ' to ' + n(high[0]) +
          ', y ' + n(low[1]) + ' to ' + n(high[1]) + ', z ' + n(low[2]) + ' to ' + n(high[2]) + (notes.length ? '; ' + notes.join('; ') : ''),
      })
    })
    lines.push('Lights: ' + (lights.slice(0, 8).join(', ') || 'none') + (lights.length > 8 ? ' and ' + (lights.length - 8) + ' more' : '') + '.')
    if (moved !== undefined)
      lines.push(moved < 0.5
        ? 'The camera did not move while the forward key was held for three seconds.'
        : 'The camera moved ' + n(moved) + ' while the forward key was held for three seconds.')
    lines.push(found.length + ' meshes, the largest first, with the space they take up:')
    const seen = new Set()
    for (const { text } of found.sort((a, b) => b.size - a.size))
      if (!seen.has(text) && seen.size < 14) lines.push([text, seen.add(text)][0])
    return lines.join('\n').slice(0, 3000)
  }

  let looking = false
  addEventListener('message', async (e) => {
    if (e.source !== parent || e.origin !== ${JSON.stringify(appOrigin)} || !e.data || e.data.rally !== 'look' || looking) return
    looking = true
    const view = { pictures: [], played: false }
    try {
      await settled()
      let canvas = stage()
      const shots = [await picture()]
      // Many games make their canvas only when they start.
      const start = !canvas && e.data.game && startButton()
      if (start) {
        view.played = true
        start.click()
        await wait(1500)
        canvas = stage()
        if (!canvas) shots.push(await picture())
      }
      if (canvas) {
        view.played = true
        shots.push(await play(canvas, picture))
        view.scene = [surface(canvas), await contents().catch(() => undefined)].filter(Boolean).join('\n').slice(0, 3000)
      } else if (!pageText() || e.data.game)
        view.scene = (pageText() ? '' : 'The page shows no text. ') +
          (e.data.game && !document.querySelector('canvas')
            ? 'The page holds no canvas' + (view.played ? ', also after its start button was pressed' : '') + '. ' +
              (renderers.length ? 'Three.js made a renderer, but its canvas is not on the page. ' : 'No Three.js renderer was made. ')
            : '') +
          'Its elements are: ' +
          document.body.innerHTML.replace(/<script[^]*?<\/script>/g, '').replace(/\s+/g, ' ').slice(0, 1200)
      view.pictures = shots.filter(Boolean)
    } catch {}
    view.text = pageText().slice(0, 3000)
    // Only these start a repair. A picture can be misread, and these cannot.
    const shows = Array.from(document.querySelectorAll('img, svg, video, canvas, iframe, input, button')).some((el) => el.getClientRects().length)
    if (problems.some((p) => /^(error|rejection)$/.test(p.kind))) view.fault = 'error'
    else if (!view.text && !shows) view.fault = 'blank'
    else if (/^(The canvas itself is one flat color|The page holds \d+ large canvases|Three\.js has a renderer, but nothing|The page holds no canvas)/m.test(view.scene || '')) view.fault = 'scene'
    view.errors = await Promise.all(problems.slice(0, 5).map(async (p) => {
      const from = await origins(p).catch(() => '')
      return ((from ? '' : p.source ? p.source + ' ' : '') + p.message.slice(0, 400) + (from ? '\n' + from : '')).slice(0, 1000)
    }))
    looking = false
    parent.postMessage({ rally: 'looked', id: e.data.id, view }, ${JSON.stringify(appOrigin)})
  })
`
