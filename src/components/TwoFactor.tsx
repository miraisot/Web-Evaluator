import { FormEvent, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import { toast } from '../lib/toast'
import Field from './Field'

// Two-factor login with an authenticator app (Google Authenticator, Microsoft
// Authenticator, 1Password …). The page only asks for the code; the database
// refuses admin rights without it (is_admin in
// migration_indexes_flags_errors_2fa.sql).

const explain = (m: string) => /invalid|expired/i.test(m)
  ? 'That code is not right. Codes change every 30 seconds: type the one showing now, and check that your phone\'s clock is set automatically.'
  : /rate|too many/i.test(m) ? 'Too many tries. Wait a minute, then try again.' : m

function CodeForm({ button, verify }: { button: string; verify: (code: string) => Promise<string | null> }) {
  const [code, setCode] = useState('')
  const [err, setErr] = useState<string>()
  const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!/^\d{6}$/.test(code)) { setErr('Enter the 6 digits shown in your authenticator app.'); return }
    setBusy(true); setErr(undefined)
    const error = await verify(code).catch(x => (x as Error).message)
    setBusy(false)
    if (error) { setErr(explain(error)); setCode('') }
  }
  return (
    <form onSubmit={submit} noValidate className="space-y-3">
      <Field label="6-digit code" error={err}>
        <input className="input text-center text-lg tracking-[0.4em] font-mono" inputMode="numeric" autoComplete="one-time-code" autoFocus maxLength={6}
          value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} />
      </Field>
      <button className="btn w-full" disabled={busy}>{busy ? 'Checking…' : button}</button>
    </form>
  )
}

/** Shown after the password when the account has two-factor login. */
export function TwoFactorPrompt({ onDone }: { onDone: () => void }) {
  const { signOut } = useAuth()
  async function verify(code: string): Promise<string | null> {
    const { data, error } = await supabase.auth.mfa.listFactors()
    if (error) return error.message
    // Someone may have a second phone as a backup: the code can be from either.
    let last = 'No authenticator app is set up for this account.'
    for (const f of data.totp) {
      const { error: wrong } = await supabase.auth.mfa.challengeAndVerify({ factorId: f.id, code })
      if (!wrong) { onDone(); return null }
      last = wrong.message
    }
    return last
  }
  return (
    <div className="min-h-screen grid place-items-center p-6">
      <div className="card w-full max-w-sm space-y-4">
        <h1 className="text-lg font-semibold text-center">Enter your login code</h1>
        <p className="text-sm text-vs-mute text-center">Open your authenticator app and type the code for Mirai Evaluation.</p>
        <CodeForm button="Continue" verify={verify} />
        <p className="text-xs text-vs-mute text-center">Lost your phone? Ask whoever manages the Supabase project to remove the old one.</p>
        <button type="button" className="btn-ghost w-full" onClick={() => void signOut()}>Sign out</button>
      </div>
    </div>
  )
}

/** Turn two-factor login on or off (Admin → System). */
export function TwoFactorSettings() {
  const { refreshTwoFactor } = useAuth()
  const [phones, setPhones] = useState<{ id: string; name: string; since: string }[] | null>(null)
  const [setup, setSetup] = useState<{ id: string; qr: string; secret: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function load() {
    const { data, error } = await supabase.auth.mfa.listFactors()
    if (error) { setErr(error.message); return }
    setErr(null)
    setPhones(data.totp.map(f => ({ id: f.id, name: f.friendly_name || 'Authenticator app', since: f.created_at })))
  }
  useEffect(() => { void load() }, [])

  async function start() {
    setBusy(true)
    // Leftovers of a setup that was never finished would block a new one.
    const { data } = await supabase.auth.mfa.listFactors()
    for (const f of data?.all ?? []) if (f.status === 'unverified') await supabase.auth.mfa.unenroll({ factorId: f.id })
    const { data: made, error } = await supabase.auth.mfa.enroll({
      factorType: 'totp', issuer: 'Mirai Evaluation', friendlyName: `Authenticator ${new Date().toLocaleString()}`,
    })
    setBusy(false)
    if (error) { toast.error(`Could not start the setup: ${error.message}`); return }
    setSetup({ id: made.id, qr: made.totp.qr_code, secret: made.totp.secret })
  }
  async function finish(code: string): Promise<string | null> {
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: setup!.id, code })
    if (error) return error.message
    setSetup(null)
    toast.success('Two-factor login is on. You will need the code at your next sign-in.')
    refreshTwoFactor()
    void load()
    return null
  }
  async function remove(id: string) {
    if (!confirm(phones!.length > 1 ? 'Remove this authenticator?' : 'Turn off two-factor login? Your password alone will open the admin pages again.')) return
    const { error } = await supabase.auth.mfa.unenroll({ factorId: id })
    if (error) { toast.error(`Could not remove it: ${error.message}`); return }
    await supabase.auth.refreshSession()
    refreshTwoFactor()
    toast.success(phones!.length > 1 ? 'Authenticator removed.' : 'Two-factor login is off.')
    void load()
  }

  return (
    <section className="card space-y-3">
      <h2 className="font-semibold">Two-factor login <span className={`text-xs font-normal ml-2 ${phones?.length ? 'text-ok' : 'text-warn'}`}>{phones ? (phones.length ? 'On' : 'Off') : ''}</span></h2>
      <p className="text-sm text-vs-mute">After your password you also type a code from your phone, so a stolen password alone can't open the admin pages.</p>
      {err && <p className="text-sm text-bad" role="alert">Could not check it: {err} <button className="underline" onClick={() => void load()}>Try again</button></p>}
      {phones?.map(p => (
        <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 border border-vs-border rounded px-3 py-2 text-sm">
          <span>{p.name}</span>
          <button className="btn-ghost text-bad" onClick={() => void remove(p.id)}>Remove</button>
        </div>
      ))}
      {setup ? (
        <div className="grid sm:grid-cols-[auto_1fr] gap-4 border-t border-vs-border pt-3">
          <img src={setup.qr} alt="QR code for your authenticator app" width={176} height={176} className="bg-white rounded p-2" />
          <div className="space-y-3 text-sm min-w-0">
            <p>1. Scan this with an authenticator app. Can't scan? Type this key: <code className="font-mono text-xs break-all text-vs-text">{setup.secret}</code></p>
            <p>2. Type the code the app shows.</p>
            <CodeForm button="Turn on" verify={finish} />
            <button className="btn-ghost w-full" onClick={() => setSetup(null)}>Cancel</button>
          </div>
        </div>
      ) : phones && (
        <button className={phones.length ? 'btn-ghost' : 'btn'} disabled={busy} onClick={() => void start()}>
          {busy ? 'Preparing…' : phones.length ? 'Add a second phone as backup' : 'Set up two-factor login'}
        </button>
      )}
    </section>
  )
}
