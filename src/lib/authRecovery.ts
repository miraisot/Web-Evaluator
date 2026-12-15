// Helps a page recover when the student's login has quietly expired.
//
// A laptop that slept, a throttled background tab, or two exam tabs refreshing
// the same login at once can leave the browser holding an expired token. Every
// request then fails with 401 ("JWT expired") and, without help, the exam page
// just shows "Offline" forever while the student waits.

import { supabase } from './supabase'

interface ErrLike { code?: string; message?: string; status?: number }

/** True when the server rejected the login itself (not the exam session, not the network). */
export function isAuthError(e: ErrLike | null | undefined): boolean {
  if (!e) return false
  if (e.status === 401) return true
  // PostgREST: PGRST301 = JWT invalid, PGRST303 = JWT claims invalid / expired.
  if (e.code === 'PGRST301' || e.code === 'PGRST303') return true
  return /jwt|token is expired|invalid refresh token/i.test(e.message || '')
}

let inFlight: Promise<'ok' | 'expired'> | null = null

/**
 * Asks Supabase for a fresh token. 'ok' = carry on (retry the request);
 * 'expired' = the login cannot be renewed and the student must sign in again.
 * A network failure counts as 'ok' so the caller's normal retry/backoff runs.
 * Calls made at the same time share one refresh (a second one would burn the
 * single-use refresh token and cause the very error we are recovering from).
 */
export function refreshLogin(): Promise<'ok' | 'expired'> {
  if (inFlight) return inFlight
  inFlight = (async () => {
    try {
      const { data, error } = await supabase.auth.refreshSession()
      if (data.session) return 'ok' as const
      if (!error) return 'expired' as const
      // 400 / 401 / 403 from the auth server = refresh token is no longer valid.
      const status = (error as ErrLike).status
      return status === 400 || status === 401 || status === 403 || /refresh token|session/i.test(error.message)
        ? 'expired' as const
        : 'ok' as const
    } catch {
      return 'ok' as const
    } finally {
      setTimeout(() => { inFlight = null }, 0)
    }
  })()
  return inFlight
}

/**
 * Drops the dead login on this computer only (no network call, exam tokens and
 * the locally saved draft are kept) so the app shows the sign-in page.
 */
export async function signOutLocal() {
  await supabase.auth.signOut({ scope: 'local' })
}
