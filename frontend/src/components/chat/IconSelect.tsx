import { ChevronDown } from 'lucide-react'

// A compact dropdown that shows the current choice as an icon. The native select covers it, so
// keyboard use and labels work as usual.
export function IconSelect({
  label,
  value,
  options,
  onChange,
  className = '',
}: {
  label: string
  value: string
  options: { value: string; label: string; icon: React.ReactNode }[]
  onChange: (value: string) => void
  className?: string
}) {
  const current = options.find((o) => o.value === value) ?? options[0]
  return (
    <label className={'icon-select ' + className} title={label + ': ' + current.label}>
      {current.icon}
      <ChevronDown className="chevron" />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  )
}
