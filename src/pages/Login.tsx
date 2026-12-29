import { FormEvent, useState } from 'react'
import { Navigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/auth'
import Field, { focusFirstError, isEmail } from '../components/Field'
import { CAMPUSES, SECTIONS, SEMESTERS, sectionLabel } from '../lib/types'
import Logo from '../components/Logo'

type Mode = 'signin' | 'signup' | 'forgot'

// Under heavy load Supabase answers with rate-limit or server errors that
// would otherwise read like a wrong password. Say what actually happened.
function friendlySignInError(error: { message: string; status?: number }): string {
  const m = error.message || ''
  if (error.status === 429 || /rate limit|too many/i.test(m)) {
    return 'Too many people are signing in right now. Wait about a minute, then try again. Your password is probably fine.'
  }
  if ((error.status && error.status >= 500) || /timeout|timed out|failed to fetch|network|unavailable|gateway/i.test(m)) {
    return 'The server is busy or unreachable. Wait a few seconds and try again. This is not a password problem.'
  }
  if (/email not confirmed/i.test(m)) {
    return 'Your email is not verified yet. Open the verification email we sent you, or use "resend the email".'
  }
  if (/invalid login credentials/i.test(m)) {
    return 'Email or password is incorrect. Check for typos, or use "Forgot password?".'
  }
  return m
}

/** Supabase could not send the email: its limit was reached, or the email service refused it. */
function emailError(message: string): string {
  return /sending|smtp|rate|limit/i.test(message)
    ? 'We could not send the email right now. Wait a few minutes and try again, or ask your teacher for a temporary password.'
    : message
}

/** Rate-limited or server busy / unreachable: worth retrying automatically. */
function isRetryableSignInError(error: { message: string; status?: number }): boolean {
  const m = error.message || ''
  return error.status === 429 || (error.status !== undefined && error.status >= 500)
    || /rate limit|too many|timeout|timed out|failed to fetch|network|unavailable|gateway/i.test(m)
}

export default function Login() {
  const { session, loading } = useAuth()
  const [mode, setMode] = useState<Mode>('signin')

  // Shared
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  // Signup extras
  const [fullName, setFullName] = useState('')
  const [uid, setUid] = useState('')
  const [campus, setCampus] = useState('')
  const [semester, setSemester] = useState('')
  const [section, setSection] = useState('')

  const [err, setErr] = useState<string | null>(null)
  const [fieldErrs, setFieldErrs] = useState<Partial<Record<'fullName' | 'uid' | 'campus' | 'email' | 'password' | 'confirm', string>>>({})
  const [info, setInfo] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const [resending, setResending] = useState(false)

  if (!loading && session) return <Navigate to="/" replace />

  function switchMode(next: Mode) {
    setMode(next); setErr(null); setFieldErrs({}); setInfo(null); setSentTo(null)
  }

  // ---------- Post-signup / forgot "check your email" screen ----------
  if (sentTo) {
    async function resend() {
      setResending(true); setErr(null); setInfo(null)
      if (mode === 'forgot') {
        const { error } = await supabase.auth.resetPasswordForEmail(sentTo!, {
          redirectTo: `${window.location.origin}/reset-password`,
        })
        setResending(false)
        if (error) setErr(emailError(error.message))
        else setInfo('Reset email resent.')
      } else {
        const { error } = await supabase.auth.resend({ type: 'signup', email: sentTo! })
        setResending(false)
        if (error) setErr(emailError(error.message))
        else setInfo('Verification email resent.')
      }
    }
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="card w-full max-w-md space-y-4 text-center">
          <div className="text-4xl">📬</div>
          <h1 className="text-lg font-semibold">Check your email</h1>
          <p className="text-sm text-vs-mute">
            We sent a {mode === 'forgot' ? 'password reset' : 'verification'} link to{' '}
            <span className="text-vs-text font-mono">{sentTo}</span>.
          </p>
          <p className="text-xs text-vs-mute">
            Didn't get it? Check your spam folder, or
            <button onClick={resend} disabled={resending}
              className="text-vs-accent hover:underline disabled:opacity-50 ml-1">
              {resending ? 'resending…' : 'resend the email'}
            </button>.
          </p>
          {info && <div className="text-xs text-ok">{info}</div>}
          {err && <div className="text-xs text-warn">{err}</div>}
          <button type="button" onClick={() => switchMode('signin')} className="btn-ghost w-full">
            Back to sign in
          </button>
        </div>
      </div>
    )
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    const form = e.currentTarget as HTMLElement
    const cleanUid = uid.replace(/\s+/g, '').toUpperCase()
    const found: typeof fieldErrs = {}
    if (!email.trim()) found.email = 'Enter your email.'
    else if (!isEmail(email.trim())) found.email = 'This does not look like an email address. Example: name@college.edu'
    if (mode !== 'forgot' && !password) found.password = 'Enter your password.'
    if (mode === 'signup') {
      if (!fullName.trim()) found.fullName = 'Enter your name.'
      if (!cleanUid) found.uid = 'Enter your UID. It is on your ID card.'
      if (!campus) found.campus = 'Choose your campus.'
      if (password && password.length < 6) found.password = 'Use at least 6 characters.'
      else if (password !== confirmPassword) found.confirm = 'This is not the same as the password above.'
    }
    setFieldErrs(found); setErr(null); setInfo(null)
    if (Object.keys(found).length) { focusFirstError(form); return }
    setBusy(true)

    if (mode === 'signin') {
      // A whole classroom shares one public IP, and Supabase limits sign-ins
      // per IP: in a load test only 30 of 100 simultaneous sign-ins got in on
      // the first try. Rate-limit and busy-server answers are retried here by
      // themselves, with a growing random wait so the class spreads out,
      // instead of making every student press the button again at once.
      const MAX_TRIES = 8
      for (let attempt = 1; ; attempt++) {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password })
        if (!error) { setBusy(false); setInfo(null); return }
        if (!isRetryableSignInError(error) || attempt >= MAX_TRIES) {
          setBusy(false); setInfo(null)
          setErr(friendlySignInError(error))
          return
        }
        const waitS = Math.round(Math.min(60, 10 * attempt) + Math.random() * 15)
        for (let left = waitS; left > 0; left--) {
          setInfo(`Many people are signing in right now. Trying again by itself in ${left} s (try ${attempt + 1} of ${MAX_TRIES}). Keep this page open.`)
          await new Promise(r => setTimeout(r, 1000))
        }
      }
    }

    if (mode === 'forgot') {
      const redirectTo = `${window.location.origin}/reset-password`
      const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo })
      setBusy(false)
      if (error) {
        setErr(emailError(error.message))
      } else {
        setSentTo(email)
      }
      return
    }

    // signup
    const { data, error } = await supabase.auth.signUp({
      email: email.trim(), password,
      options: {
        emailRedirectTo: `${window.location.origin}/`,
        data: {
          full_name: fullName.trim(),
          uid: cleanUid,
          campus: campus.trim(),
          semester: semester.trim(),
          section: section.trim(),
        },
      },
    })
    setBusy(false)
    if (error) {
      if (/already registered|already exists/i.test(error.message)) {
        setFieldErrs({ email: 'This email already has an account. Sign in, or use "Forgot password?".' }); focusFirstError(form)
      } else if (/password/i.test(error.message)) {
        setFieldErrs({ password: error.message }); focusFirstError(form)
      } else if (/database error saving new user/i.test(error.message)) {
        // What Supabase answers when an admin has switched new accounts off.
        setErr('New accounts are closed right now. Ask your teacher.')
      } else if (/error sending/i.test(error.message)) {
        setErr(emailError(error.message))
      } else setErr(friendlySignInError(error))
      return
    }
    if (!data.session) setSentTo(email)   // Email confirmation ON
  }

  return (
    <div className="min-h-screen grid place-items-center p-6">
      <form onSubmit={submit} noValidate className="card w-full max-w-md space-y-3 relative overflow-hidden">
        <div className="absolute inset-x-0 top-0 h-1 bg-gradient-to-r from-mirai-blue to-mirai-teal" aria-hidden />
        <div className="flex flex-col items-center gap-2 pt-2 pb-1">
          <Logo alt="Mirai School of Technology" height={32} />
          <div className="text-xs uppercase tracking-[0.2em] text-vs-mute">Mirai Evaluation</div>
        </div>
        <h1 className="text-lg font-semibold text-center">
          {mode === 'signin' ? 'Sign in' : mode === 'signup' ? 'Create account' : 'Reset password'}
        </h1>

        {mode === 'signup' && (
          <>
            <Field label="Full name" error={fieldErrs.fullName}>
              <input className="input" autoComplete="name" value={fullName} onChange={e => setFullName(e.target.value)} />
            </Field>
            <Field label="UID" error={fieldErrs.uid}>
              <input
                className="input font-mono uppercase placeholder:normal-case placeholder:font-sans"
                value={uid}
                onChange={e => setUid(e.target.value)}
                placeholder="Your university ID"
                autoComplete="off"
              />
            </Field>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Campus" error={fieldErrs.campus}>
                <select className="input" value={campus} onChange={e => setCampus(e.target.value)}>
                  <option value="">— choose —</option>
                  {CAMPUSES.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </Field>
              <Field label="Section">
                <select className="input" value={section} onChange={e => setSection(e.target.value)}>
                  <option value="">— choose —</option>
                  {SECTIONS.map(s => <option key={s} value={s}>{sectionLabel(s)}</option>)}
                </select>
              </Field>
            </div>
            <Field label="Semester">
              <select className="input" value={semester} onChange={e => setSemester(e.target.value)}>
                <option value="">— choose —</option>
                {SEMESTERS.map(s => <option key={s} value={s}>{s === 'Dummy' ? 'Dummy' : `Semester ${s}`}</option>)}
              </select>
            </Field>
            <button
              type="button"
              className="text-[11px] text-vs-accent hover:underline"
              onClick={() => { setCampus('Dummy'); setSection('Dummy'); setSemester('Dummy') }}
            >Fill all three with Dummy</button>
          </>
        )}

        <Field label="Email" error={fieldErrs.email}>
          <input className="input" type="email" value={email} onChange={e => setEmail(e.target.value)} autoComplete="email" />
        </Field>

        {mode !== 'forgot' && (
          <Field label="Password" error={fieldErrs.password}>
            <input className="input" type="password" value={password} onChange={e => setPassword(e.target.value)}
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} />
          </Field>
        )}

        {mode === 'signup' && (
          <Field label="Confirm password" error={fieldErrs.confirm ?? (confirmPassword && password !== confirmPassword ? "Passwords don't match yet." : undefined)}>
            <input className="input" type="password" value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)}
              autoComplete="new-password" />
          </Field>
        )}

        {err && <div className="text-bad text-sm" role="alert">{err}</div>}
        {info && <div className="text-ok text-sm">{info}</div>}

        <button className="btn w-full" disabled={busy}>
          {busy ? '…' :
            mode === 'signin' ? 'Sign in' :
            mode === 'signup' ? 'Create account' :
            'Send reset link'}
        </button>

        {/* Mode toggles */}
        <div className="flex items-center justify-between pt-1 text-xs">
          {mode === 'signin' && (
            <>
              <button type="button" onClick={() => switchMode('signup')} className="text-vs-mute hover:text-vs-text">
                No account? <span className="text-vs-accent">Sign up</span>
              </button>
              <button type="button" onClick={() => switchMode('forgot')} className="text-vs-accent hover:underline">
                Forgot password?
              </button>
            </>
          )}
          {mode === 'signup' && (
            <button type="button" onClick={() => switchMode('signin')} className="text-vs-mute hover:text-vs-text">
              Have an account? <span className="text-vs-accent">Sign in</span>
            </button>
          )}
          {mode === 'forgot' && (
            <button type="button" onClick={() => switchMode('signin')} className="text-vs-mute hover:text-vs-text">
              ← Back to sign in
            </button>
          )}
        </div>
      </form>
    </div>
  )
}
