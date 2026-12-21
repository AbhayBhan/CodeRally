import { useEffect, useState } from 'react'
import { Monitor, Moon, Sun } from 'lucide-react'
import { Icon } from '../components/ui/Icon'

// The chosen theme (system, light or dark), remembered in this browser, and its switch.
export function useTheme() {
  const [mode, setMode] = useState(localStorage.theme ?? 'system')
  const media = matchMedia('(prefers-color-scheme: dark)')
  const [dark, setDark] = useState(media.matches)
  useEffect(() => {
    const f = () => setDark(media.matches)
    media.addEventListener('change', f)
    return () => media.removeEventListener('change', f)
  }, [])
  const theme = mode === 'system' ? (dark ? 'dark' : 'light') : mode
  useEffect(() => {
    localStorage.theme = mode
    document.documentElement.dataset.theme = theme
  }, [mode, theme])
  return {
    theme,
    toggle: (
      <div className="switch" aria-label="Appearance">
        {[Monitor, Sun, Moon].map((Glyph, i) => {
          const value = ['system', 'light', 'dark'][i]
          return (
            <Icon
              key={value}
              label={value + ' theme'}
              aria-pressed={mode === value}
              onClick={() => setMode(value)}
            >
              <Glyph />
            </Icon>
          )
        })}
      </div>
    ),
  }
}
