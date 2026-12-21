import type { CSSProperties } from 'react'

// Each person has a color index. The first 12 come from the theme; later ones are generated.
export function pigment(index: number) {
  return index < 12
    ? 'var(--u' + index + ')'
    : 'light-dark(hsl(' + index * 137.508 + ' 65% 35%),hsl(' + index * 137.508 + ' 76% 73%))'
}
export function color(index = 0) {
  return { '--person': pigment(index) } as CSSProperties
}
