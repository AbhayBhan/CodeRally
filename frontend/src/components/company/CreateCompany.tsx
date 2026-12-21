import { useState } from 'react'
import { Building2 } from 'lucide-react'
import { api } from '../../services/api'
import { Banner } from '../ui/Banner'
import { useSubmit } from '../../hooks/useSubmit'

// Shown on the dashboard to someone signed in without a company.
export function CreateCompany() {
  const [company, set] = useState('')
  const { busy, error, fail, run } = useSubmit()
  return (
    <form
      className="create-company island"
      onSubmit={(e) => {
        e.preventDefault()
        void run(async () => {
          await api('company/create', { name: company })
          location.reload()
        })
      }}
    >
      <Building2 />
      <div>
        <b>Create your company</b>
        <p>Projects you create then belong to the company, and you can invite your team.</p>
      </div>
      <input
        required
        maxLength={80}
        placeholder="Company name"
        aria-label="Company name"
        value={company}
        onChange={(e) => set(e.target.value)}
      />
      <button className="primary" disabled={busy}>
        Create
      </button>
      <Banner message={error} close={() => fail('')} />
    </form>
  )
}
