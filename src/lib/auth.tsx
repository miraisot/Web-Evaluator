import { createContext, useContext, useEffect, useRef, useState, ReactNode } from 'react'
import { Session } from '@supabase/supabase-js'
import { supabase } from './supabase'
import { forgetExamTokens } from './examSession'
import { forgetPages } from './pageState'
import { resetGrading } from './gradingRun'
import { sleep, withRetry } from './retry'
import type { Profile } from './types'

/** Signed in with a temporary password from an admin: their own comes first. */
export const mustChangePassword = (s: Session | null) => s?.user.user_metadata?.must_change_password === true

interface AuthCtx {
  session: Session | null
  profile: Profile | null
  loading: boolean
  /** The profile could not be loaded yet; it is being retried. */
  unreachable: boolean
  /** The password was right, but the two-factor code is still missing. */
  needsCode: boolean
  /** Two-factor login is set up on this account. */
  hasTwoFactor: boolean
  /** Call after the code was entered or two-factor login was changed. */
  refreshTwoFactor: () => void
  signOut: () => Promise<void>
}

const Ctx = createContext<AuthCtx>({
  session: null, profile: null, loading: true, unreachable: false,
  needsCode: false, hasTwoFactor: false, refreshTwoFactor: () => {}, signOut: async () => {},
})

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [profile, setProfile] = useState<Profile | null>(null)
  const [loading, setLoading] = useState(true)
  const [unreachable, setUnreachable] = useState(false)
  const lastUser = useRef<string>()
  const [twoFactor, setTwoFactor] = useState({ needsCode: false, on: false })

  // Read from the stored login, no request. This only decides what to show;
  // the database makes the real decision.
  async function checkTwoFactor() {
    try {
      const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      const on = data?.nextLevel === 'aal2'
      setTwoFactor({ needsCode: on && data?.currentLevel !== 'aal2', on })
    } catch { setTwoFactor({ needsCode: false, on: false }) }
  }

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      lastUser.current = data.session?.user.id
      setSession(data.session)
      if (!data.session) setLoading(false)
    })
    // Only react to real sign-in / sign-out transitions. Supabase also fires
    // TOKEN_REFRESHED / INITIAL_SESSION on tab focus with a fresh session
    // object; updating state for those would re-run the profile fetch and
    // flip `loading` to true, which unmounts whichever page the user is on
    // (editor state gets lost — feels like a reload).
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED') {
        setSession(prev => {
          if (prev?.user.id === s?.user.id && mustChangePassword(prev) === mustChangePassword(s)) return prev
          return s
        })
        if (event !== 'USER_UPDATED' && s?.user.id !== lastUser.current) { lastUser.current = s?.user.id; forgetPages(); resetGrading() }
        if (!s) { setProfile(null); setLoading(false); setTwoFactor({ needsCode: false, on: false }) }
      }
    })
    return () => sub.subscription.unsubscribe()
  }, [])

  useEffect(() => {
    if (!session) return
    // Don't flip loading to true on refetches — it unmounts the current page.
    // Only show the top-level "Loading…" screen while we have no profile yet.
    setLoading(p => (profile ? p : true))
    // Keep trying while the server can't be reached: going on without a
    // profile sent admins to the student page and left students on "Loading…".
    let cancelled = false
    ;(async () => {
      while (!cancelled) {
        try {
          const data = await withRetry(() => supabase
            .from('profiles')
            .select('id, email, role, full_name, uid, campus, semester, section')
            .eq('id', session.user.id)
            .maybeSingle())
          if (cancelled) return
          await checkTwoFactor()
          if (cancelled) return
          setProfile(data as Profile | null)
          setUnreachable(false)
          setLoading(false)
          return
        } catch {
          if (cancelled) return
          setUnreachable(true)
          await sleep(5000 + Math.random() * 5000)
        }
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session])

  async function signOut() {
    forgetExamTokens()
    // 'local' = sign out of THIS browser only. The default ('global') also
    // ended the student's login on every other device, so signing out on a
    // lab PC or phone silently broke an exam open elsewhere: its next token
    // refresh failed (400 "Refresh Token Not Found") and it stopped saving.
    await supabase.auth.signOut({ scope: 'local' })
  }

  return <Ctx.Provider value={{ session, profile, loading, unreachable, needsCode: twoFactor.needsCode, hasTwoFactor: twoFactor.on, refreshTwoFactor: () => void checkTwoFactor(), signOut }}>{children}</Ctx.Provider>
}

export const useAuth = () => useContext(Ctx)
