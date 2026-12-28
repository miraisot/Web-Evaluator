import { FormEvent, ReactNode, useState } from 'react'
import { supabase } from '../lib/supabase'
import Field, { focusFirstError } from './Field'
import { TwoFactorPrompt } from './TwoFactor'

/** For someone who is signed in: by the link in the reset email, or with a temporary password. */
export default function NewPasswordForm({ title, children, onDone }: { title: string; children?: ReactNode; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [err, setErr] = useState<{ password?: string; confirm?: string; form?: string }>({})
  const [needsCode, setNeedsCode] = useState(false)
  const [busy, setBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    const found: typeof err = {}
    if (password.length < 6) found.password = 'Use at least 6 characters.'
    else if (password !== confirmPassword) found.confirm = 'This is not the same as the password above.'
    setErr(found)
    if (Object.keys(found).length) { focusFirstError(e.currentTarget as HTMLElement); return }
    await save()
  }

  async function save() {
    setBusy(true); setNeedsCode(false)
    // Also ends the request to choose one, if an admin set a temporary password.
    const { error } = await supabase.auth.updateUser({ password, data: { must_change_password: null } })
    setBusy(false)
    // With two-factor login on, Supabase wants the code before a new password.
    if (error?.code === 'insufficient_aal') { setNeedsCode(true); return }
    if (error?.code === 'same_password') { setErr({ password: 'Choose a different password from the one you signed in with.' }); return }
    if (error) { setErr(/password/i.test(error.message) ? { password: error.message } : { form: error.message }); return }
    onDone()
  }

  if (needsCode) return <TwoFactorPrompt onDone={() => void save()} />

  return (
    <div className="min-h-screen grid place-items-center p-6">
      <form onSubmit={submit} noValidate className="card w-full max-w-sm space-y-3">
        <h1 className="text-lg font-semibold">{title}</h1>
        {children}
        <Field label="New password" error={err.password}>
          <input className="input" type="password"
            value={password} onChange={e => setPassword(e.target.value)} autoComplete="new-password" />
        </Field>
        <Field label="Confirm new password" error={err.confirm}>
          <input className="input" type="password"
            value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} autoComplete="new-password" />
        </Field>
        {err.form && <div className="text-bad text-sm" role="alert">{err.form}</div>}
        <button className="btn w-full" disabled={busy}>{busy ? '…' : 'Update password'}</button>
      </form>
    </div>
  )
}
