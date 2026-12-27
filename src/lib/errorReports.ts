import { supabase, supabaseConfigured } from './supabase'

// Tells the admins when something breaks in someone's browser (Admin →
// System), without saying who it was: no name, email, id or student work.

declare const __RELEASE__: string

// Not faults in this app: browser noise, a lost connection, extensions.
const IGNORE = /ResizeObserver loop|^Script error\.?$|AbortError|aborted|Canceled|Failed to fetch|NetworkError|Load failed|timed out|(chrome|moz|safari-web)-extension:/i
const MAX_PER_VISIT = 5
const sent = new Set<string>()

/** Removes what could identify a person or quote their work. */
export function scrub(text: string): string {
  return text
    .replace(/eyJ[\w-]+\.[\w-]+(\.[\w-]+)?/g, ':token')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, ':email')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\?[^\s:)"']+/g, '')
    .replace(/(["'`])(?:(?!\1)[^\n]){25,}\1/g, '$1…$1')
}

export function reportError(error: unknown): void {
  const e = error instanceof Error ? error : new Error(String(error ?? 'Unknown error'))
  const raw = `${e.name}: ${e.message}`
  if (!supabaseConfigured || IGNORE.test(raw) || IGNORE.test(e.stack ?? '')) return
  const message = scrub(raw).slice(0, 300)
  if (sent.has(message) || sent.size >= MAX_PER_VISIT) return
  sent.add(message)
  // Best effort: a failed report must never cause another error.
  void supabase.rpc('report_client_error', {
    p_message: message,
    p_stack: scrub(e.stack ?? '').slice(0, 2000),
    p_page: scrub(window.location.pathname),
    p_release: __RELEASE__,
    p_browser: navigator.userAgent.slice(0, 200),
  }).then(() => {}, () => {})
}

export function watchForErrors(): void {
  window.addEventListener('error', e => { if (e.error) reportError(e.error) })
  window.addEventListener('unhandledrejection', e => reportError(e.reason))
  // Something the Content-Security-Policy (vercel.json) stopped: a break-in
  // attempt, or a new feature that the policy has to allow.
  document.addEventListener('securitypolicyviolation', e => {
    if (e.disposition === 'enforce') reportError(new Error(`Blocked by the site's security rules: ${e.effectiveDirective} ${e.blockedURI.split('?')[0]}`))
  })
}
