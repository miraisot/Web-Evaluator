import { FormEvent, useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import Field, { focusFirstError } from '../components/Field'
import { TwoFactorPrompt } from '../components/TwoFactor'

export default function ResetPassword() {
  const nav = useNavigate()
  const [ready, setReady] = useState(false)   // we have a recovery session
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [err, setErr] = useState<{ password?: string; confirm?: string; form?: string }>({})
  const [needsCode, setNeedsCode] = useState(false)
  const [done, setDone] = useState(false)
  const [busy, setBusy] = useState(false)

  // When the user arrives via the reset email, Supabase JS parses the URL
  // hash and fires PASSWORD_RECOVERY. Only allow the new-password form then.
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY' || (event === 'SIGNED_IN' && session)) {
        setReady(true)
      }
    })
    // Also set ready if we already have a session (e.g. refresh after click)
    supabase.auth.getSession().then(({ data }) => { if (data.session) setReady(true) })
    return () => data.subscription.unsubscribe()
  }, [])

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
    const { error } = await supabase.auth.updateUser({ password })
    setBusy(false)
    // With two-factor login on, Supabase wants the code before a new password.
    if (error?.code === 'insufficient_aal') { setNeedsCode(true); return }
    if (error) { setErr(/password/i.test(error.message) ? { password: error.message } : { form: error.message }); return }
    setDone(true)
    setTimeout(() => nav('/'), 1500)
  }

  if (needsCode) return <TwoFactorPrompt onDone={() => void save()} />

  if (done) {
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="card max-w-sm text-center space-y-3">
          <div className="text-4xl">✓</div>
          <h1 className="text-lg font-semibold">Password updated</h1>
          <p className="text-sm text-vs-mute">Redirecting you to the app…</p>
        </div>
      </div>
    )
  }

  if (!ready) {
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="card max-w-sm text-center space-y-3">
          <h1 className="text-lg font-semibold">Password reset</h1>
          <p className="text-sm text-vs-mute">
            This page needs to be opened from the reset link in your email.
            If you got here by mistake, head back to sign in.
          </p>
          <Link to="/login" className="btn inline-block">Back to sign in</Link>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen grid place-items-center p-6">
      <form onSubmit={submit} noValidate className="card w-full max-w-sm space-y-3">
        <h1 className="text-lg font-semibold">Choose a new password</h1>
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
