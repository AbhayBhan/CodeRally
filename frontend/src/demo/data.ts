// Sample project, people and conversation for the frontend-only demo.
import type { Member, Source } from '@rally/shared'
import shell from './timer.html?raw'

export { shell }
export const user: Member = { id: 'me', name: 'Abhay', role: 'owner', color: 0 }
export const maya: Member = { id: 'maya', name: 'Maya Chen', role: 'editor', color: 1 }
export const sam: Member = { id: 'sam', name: 'Sam Rivera', role: 'editor', color: 4 }
export const now = Date.now()
export const sample = { id: 'focus', name: 'Focus Timer', role: 'owner', count: 3, updated: now }
export const app = `import { useState } from 'react'
import { Timer } from './components/Timer'
import './style.css'

const FOCUS_MINUTES = 25

export default function App() {
  const [running, setRunning] = useState(false)
  const [session, setSession] = useState(0)

  function reset() {
    setRunning(false)
    setSession(session + 1)
  }

  return (
    <main>
      <header>Focus session</header>
      <Timer key={session} minutes={FOCUS_MINUTES}
        running={running} onFinish={() => setRunning(false)} />
      <div>
        <button id="start" onClick={() => setRunning(!running)}>
          {running ? 'Pause' : 'Start focus'}
        </button>
        <button onClick={reset}>Reset</button>
      </div>
    </main>
  )
}
`
const timer = `import { useEffect, useState } from 'react'

type Props = {
  minutes: number
  running: boolean
  onFinish: () => void
}

export function Timer({ minutes, running, onFinish }: Props) {
  const [left, setLeft] = useState(minutes * 60)
  useEffect(() => {
    if (!running) return
    if (!left) return onFinish()
    const tick = setTimeout(() => setLeft(left - 1), 1000)
    return () => clearTimeout(tick)
  }, [left, running, onFinish])

  const time = [Math.floor(left / 60), left % 60]
  return <>
    <output>{time.map(n => String(n).padStart(2, '0')).join(':')}</output>
    <progress value={left} max={minutes * 60} />
  </>
}
`
export const sources: Source[] = [
  { id: 'src', path: 'src', text: '', folder: true },
  { id: 'components', path: 'src/components', text: '', folder: true },
  { id: 'timer', path: 'src/components/Timer.tsx', text: timer, folder: false },
  { id: 'app', path: 'src/App.tsx', text: app, folder: false },
  {
    id: 'main',
    path: 'src/main.tsx',
    text: "import { createRoot } from 'react-dom/client'\nimport App from './App'\n\ncreateRoot(document.getElementById('root')!).render(<App />)\n",
    folder: false,
  },
  {
    id: 'style',
    path: 'src/style.css',
    text: shell.split('<style>')[1].split('</style>')[0].trim(),
    folder: false,
  },
  {
    id: 'readme',
    path: 'README.md',
    text: '# Focus Timer\n\nA quiet 25-minute timer.\n\nThis is a frontend demo. Edits reset on reload. The sample preview runs independently.',
    folder: false,
  },
]
export const unavailable = 'Frontend demo only. Server actions are disabled.'
