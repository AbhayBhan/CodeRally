import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import { api } from '../services/api'
import { Banner } from '../components/ui/Banner'
import { Brand } from '../components/ui/Brand'
import { useSubmit } from '../hooks/useSubmit'

// Log in and sign up share one page. Signing up registers a company with you as its owner.
export default function AuthPage({
  mode,
  toggle,
  next = '/',
}: {
  mode: 'login' | 'signup'
  toggle: ReactNode
  next?: string
}) {
  const [form, set] = useState({ company: '', name: '', email: '', password: '' })
  const { busy, error, fail, run } = useSubmit()
  const signup = mode === 'signup'
  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (e: { target: { value: string } }) => set({ ...form, [key]: e.target.value }),
  })
  function submit(e: FormEvent) {
    e.preventDefault()
    void run(async () => {
      await api(
        signup ? 'signup' : 'login',
        signup ? form : { email: form.email, password: form.password },
      )
      location.assign(next)
    })
  }
  return (
    <main className="center">
      <section className="welcome island auth">
        <Brand />
        <h1>{signup ? 'Create your company' : 'Welcome back'}</h1>
        <p>
          {signup
            ? 'Register your company, then invite your team to build together.'
            : 'Log in to your company workspace.'}
        </p>
        <form onSubmit={submit}>
          {signup && (
            <>
              <label>
                Company name
                <input required maxLength={80} autoComplete="organization" {...field('company')} />
              </label>
              <label>
                Your name
                <input required maxLength={80} autoComplete="name" {...field('name')} />
              </label>
            </>
          )}
          <label>
            Email
            <input required type="email" autoComplete="email" {...field('email')} />
          </label>
          <label>
            Password
            <input
              required
              type="password"
              minLength={signup ? 10 : undefined}
              autoComplete={signup ? 'new-password' : 'current-password'}
              {...field('password')}
            />
            {signup && <small>At least 10 characters.</small>}
          </label>
          <button className="primary" disabled={busy}>
            {busy ? 'Please wait…' : signup ? 'Create company' : 'Log in'}
            <ArrowRight />
          </button>
        </form>
        <p className="switch">
          {signup ? 'Already have an account? ' : 'New to Code Rally? '}
          <a href={signup ? '/login' : '/signup'}>{signup ? 'Log in' : 'Create a company'}</a>
        </p>
      </section>
      {toggle}
      <Banner message={error} close={() => fail('')} />
    </main>
  )
}
