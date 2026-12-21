import { useEffect, useRef, useState } from 'react'
import * as monaco from 'monaco-editor'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import TSWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
import JSONWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import CSSWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import HTMLWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import { MonacoBinding } from 'y-monaco'
import * as Y from 'yjs'
import { from64, to64, type Presence } from '@rally/shared'
import { Maximize2, Minimize2, X, Code2, Sparkles } from 'lucide-react'
import { Icon } from '../ui/Icon'
import { pigment } from '../../utils/colors'
import { useLive, type Live } from '../../services/live'

self.MonacoEnvironment = {
  getWorker(_, label) {
    if (label === 'typescript' || label === 'javascript') return new TSWorker()
    if (label === 'json') return new JSONWorker()
    if (label === 'css') return new CSSWorker()
    if (label === 'html') return new HTMLWorker()
    return new EditorWorker()
  },
}
for (const defaults of [
  monaco.languages.typescript.typescriptDefaults,
  monaco.languages.typescript.javascriptDefaults,
]) {
  defaults.setDiagnosticsOptions({ noSemanticValidation: true })
  defaults.setCompilerOptions({
    allowJs: true,
    jsx: monaco.languages.typescript.JsxEmit.ReactJSX,
    target: monaco.languages.typescript.ScriptTarget.ESNext,
  })
}
type Cursor = Partial<Pick<Presence, 'anchor' | 'head' | 'line' | 'editing'>>
type Props = {
  live: Live
  active?: string
  tabs: string[]
  write: boolean
  theme: string
  max: boolean
  follow?: string
  location?: { file: string; line: number }
  open: (id: string) => void
  close: (id: string) => void
  toggle: () => void
  cursor: (value: Cursor) => void
  explain: (s: string) => void
}

export default function Editor({
  active,
  tabs,
  live,
  theme,
  max,
  follow,
  location,
  open,
  close,
  write,
  toggle,
  cursor,
  explain,
}: Props) {
  const { project: p, people, peer, status } = useLive(live)
  const item = p!.items.find((i) => i.id === active)
  const doc = active ? live.docs.get(active) : undefined
  const el = useRef<HTMLDivElement>(null),
    editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const views = useRef(new Map<string, monaco.editor.ICodeEditorViewState>())
  const [selection, select] = useState(''),
    [pos, position] = useState('1:1')
  useEffect(() => {
    const ed = monaco.editor.create(el.current!, {
      model: null,
      automaticLayout: true,
      fontSize: 13,
      lineHeight: 22,
      fontFamily: '"SFMono-Regular", Consolas, "Liberation Mono", monospace',
      minimap: { enabled: false },
      padding: { top: 14 },
      scrollBeyondLastLine: false,
      renderLineHighlight: 'line',
      lineNumbersMinChars: 3,
      overviewRulerBorder: false,
      scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9 },
      fixedOverflowWidgets: true,
    })
    editor.current = ed
    return () => {
      ed.dispose()
      editor.current = null
    }
  }, [])
  useEffect(() => {
    const dark = theme === 'dark'
    monaco.editor.defineTheme('rally', {
      base: dark ? 'vs-dark' : 'vs',
      inherit: true,
      rules: [
        { token: 'comment', foreground: dark ? '83918f' : '65766f', fontStyle: 'italic' },
        { token: 'keyword', foreground: dark ? 'c4a1ff' : '7140a2' },
        { token: 'string', foreground: dark ? 'a8d9ad' : '167044' },
      ],
      colors: {
        'editor.background': dark ? '#181a1f' : '#ffffff',
        'editor.lineHighlightBackground': dark ? '#20242b' : '#f4f7f9',
        'editorLineNumber.foreground': dark ? '#717982' : '#909aa4',
      },
    })
    monaco.editor.setTheme('rally')
  }, [theme])
  useEffect(() => {
    editor.current?.updateOptions({ readOnly: !write || !!follow })
  }, [write, follow])
  useEffect(() => {
    const ed = editor.current!
    select('')
    if (!doc || !item) {
      cursor({})
      return
    }
    const field = doc.getText('source')
    const model = monaco.editor.createModel(
      field.toString(),
      undefined,
      monaco.Uri.from({ scheme: 'file', path: '/' + item.path }),
    )
    model.setEOL(monaco.editor.EndOfLineSequence.LF)
    ed.setModel(model)
    const binding = new MonacoBinding(field, model, new Set([ed]))
    ed.restoreViewState(views.current.get(item.id) ?? null)
    let editing = false,
      timer: number
    const publish = () => {
      const s = ed.getSelection()
      if (!s) return
      const relative = (p: monaco.Position) =>
        to64(
          Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(field, model.getOffsetAt(p))),
        )
      position(s.positionLineNumber + ':' + s.positionColumn)
      select(model.getValueInRange(s).slice(0, 6000))
      cursor({
        anchor: relative(s.getSelectionStart()),
        head: relative(s.getPosition()),
        line: ed.getVisibleRanges()[0]?.startLineNumber,
        editing,
      })
    }
    const listen = (u: Uint8Array, origin: unknown) => {
      if (origin !== binding) return
      editing = true
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        editing = false
        publish()
      }, 1800)
    }
    doc.on('update', listen)
    const handlers = [ed.onDidChangeCursorSelection(publish), ed.onDidScrollChange(publish)]
    publish()
    return () => {
      clearTimeout(timer)
      doc.off('update', listen)
      handlers.forEach((h) => h.dispose())
      const state = ed.getModel() === model ? ed.saveViewState() : null
      if (state) views.current.set(item.id, state)
      binding.destroy()
      if (ed.getModel() === model) ed.setModel(null)
      model.dispose()
    }
  }, [doc, item?.path, cursor])
  useEffect(() => {
    if (location?.file === active && location) {
      editor.current?.setPosition({ lineNumber: location.line, column: 1 })
      editor.current?.revealLineInCenter(location.line)
    }
  }, [location, active])
  useEffect(() => {
    const ed = editor.current!,
      model = ed.getModel()
    if (!doc || !model) return
    const decorations: monaco.editor.IModelDeltaDecoration[] = [],
      widgets: monaco.editor.IContentWidget[] = []
    for (const who of people) {
      const user = p!.members.find((m) => m.id === who.user)
      // Your other tabs and windows are you too: no second cursor with your name.
      if (who.peer === peer || who.user === live.user.id || who.file !== active || !user) continue
      const absolute = (v: string) => {
        const pos = Y.createAbsolutePositionFromRelativePosition(
          Y.decodeRelativePosition(from64(v)),
          doc,
        )
        return pos?.type === doc.getText('source') ? model.getPositionAt(pos.index) : null
      }
      try {
        if (!who.head || !who.anchor) continue
        const start = absolute(who.anchor),
          end = absolute(who.head)
        if (!start || !end) continue
        decorations.push({
          range: monaco.Range.fromPositions(start, end),
          options: { className: 'selection user' + user.color },
        })
        const node = document.createElement('div')
        node.className = 'caret user' + user.color
        const label = document.createElement('span')
        label.textContent = user.name
        node.append(label)
        const widget: monaco.editor.IContentWidget = {
          getId: () => who.peer,
          getDomNode: () => node,
          getPosition: () => ({
            position: end,
            preference: [monaco.editor.ContentWidgetPositionPreference.EXACT],
          }),
        }
        widgets.push(widget)
        ed.addContentWidget(widget)
        if (follow === who.peer && who.line && who.line !== ed.getVisibleRanges()[0]?.startLineNumber)
          ed.setScrollTop(ed.getTopForLineNumber(Math.min(who.line, model.getLineCount())))
      } catch {
        /* A remote position can arrive before the matching text. */
      }
    }
    const layer = ed.createDecorationsCollection(decorations)
    return () => {
      layer.clear()
      widgets.forEach((w) => ed.removeContentWidget(w))
    }
  }, [people, peer, p, active, doc, follow, item?.path])
  return (
    <section className="island panel editor">
      <style>
        {p!.members
          .filter((m) => m.color >= 12)
          .map((m) => '.user' + m.color + '{--person:' + pigment(m.color) + '}')
          .join('')}
      </style>
      <header className="bar">
        <div className="tabs">
          {tabs.map((id) => {
            const file = p!.items.find((f) => f.id === id)
            return (
              file && (
                <div key={id} className={'tab ' + (id === active ? 'current' : '')}>
                  <button onClick={() => open(id)} aria-pressed={id === active}>
                    <Code2 />
                    {file.path.split('/').at(-1)}
                  </button>
                  <Icon label={'Close ' + file.path} onClick={() => close(id)}>
                    <X />
                  </Icon>
                </div>
              )
            )
          })}
        </div>
        <span className="grow" />
        <Icon label={max ? 'Restore panels' : 'Maximize editor'} onClick={toggle}>
          {max ? <Minimize2 /> : <Maximize2 />}
        </Icon>
      </header>
      <div className="edit-area">
        <div className="monaco" ref={el} />
        {!doc && <div className="empty">Open a file from the explorer</div>}
      </div>
      <footer className="row">
        <small className="truncate">{item?.path}</small>
        <span className="grow" />
        {write && selection && (
          <button onClick={() => explain(selection)}>
            <Sparkles />
            Ask about selection
          </button>
        )}
        <small>{pos}</small>
        <small role="status">
          {!write
            ? 'Read only'
            : import.meta.env.DEV && import.meta.env.MODE === 'demo'
              ? 'Local demo'
              : status}
        </small>
      </footer>
    </section>
  )
}
