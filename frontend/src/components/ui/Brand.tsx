import { ArrowUpRight, CodeXml } from 'lucide-react'

// The Code Rally logo, linking home.
export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <a href="/" className="brand" aria-label="Code Rally home">
      <span className="mark">
        <CodeXml strokeWidth={2.6} />
        <ArrowUpRight />
      </span>
      {!compact && 'Code Rally'}
    </a>
  )
}
