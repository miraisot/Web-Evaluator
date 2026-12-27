// Exam session for assignments that require Safe Exam Browser.
//
// The database only shows the problem and accepts drafts/submissions when a
// request carries the token of a live exam session (header x-exam-session).
// A session is opened by `start_exam_session`, which checks the Config Key
// hash SEB computes for this page — so it only works inside SEB started with
// the exam's own .seb file. See supabase/migration_seb_gate.sql.

declare global {
  interface Window {
    SafeExamBrowser?: {
      version?: string
      security?: {
        configKey?: string
        browserExamKey?: string
        updateKeys?: (callback: () => void) => void
      }
    }
  }
}

let token: string | null = null
const storeKey = (assignmentId: string) => `web-eval:exam-session:${assignmentId}`

export function setExamToken(t: string | null) { token = t }

/**
 * The exam page for one part calls this when it opens: the header then carries
 * that part's own token (the one stored when its session started), or none —
 * never another part's. It never creates a token; `openExamSession` does,
 * once per part. Returns a cleanup that drops the header when the page closes.
 */
export function selectExamTokenFor(assignmentId: string): () => void {
  token = storedExamToken(assignmentId)
  return () => {
    // Only clear it if it is still this part's (another page may have set its own).
    if (token === storedExamToken(assignmentId)) token = null
  }
}

// Longest a request may take. Without a limit, a request lost on bad Wi-Fi can
// hang for minutes, and autosave waits for the previous save to finish.
function timeLimitMs(url: string): number {
  if (url.includes('/functions/v1/')) return 150_000 // AI grading: two slow tries
  if (url.includes('/storage/v1/')) return 180_000   // file uploads
  return 30_000
}

// Reads that are on their way. A second identical one (two parts of a page
// asking for the same thing, an impatient click) waits for the first answer.
const reading = new Map<string, Promise<Response>>()

/** Used as the Supabase client's fetch: adds the exam-session header and a time limit. */
export const examFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const isRead = (init?.method ?? 'GET').toUpperCase() === 'GET'
  if (!isRead) {
    // A read that began before this change must not answer one that comes after it.
    reading.clear()
    try { return await send(url, input, init) } finally { reading.clear() }
  }
  if (init?.signal || typeof input !== 'string' || !url.includes('/rest/v1/')) return send(url, input, init)
  const key = [url, token, ...new Headers(init?.headers)].join('\n')
  let answer = reading.get(key)
  if (!answer) {
    answer = send(url, input, init)
    reading.set(key, answer)
    const done = () => { if (reading.get(key) === answer) reading.delete(key) }
    answer.then(done, done)
  }
  return (await answer).clone()
}

const send = (url: string, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
  const limit = new AbortController()
  // "AbortError" tells supabase-js not to repeat it: four waits in a row would
  // leave the student looking at "Loading…" for two minutes.
  setTimeout(() => limit.abort(new DOMException('The request timed out', 'AbortError')), timeLimitMs(url))
  const caller = init?.signal
  if (caller?.aborted) limit.abort(caller.reason)
  else caller?.addEventListener('abort', () => limit.abort(caller.reason), { once: true })

  const headers = new Headers(init?.headers)
  if (token) headers.set('x-exam-session', token)
  return fetch(input, { ...init, headers, signal: limit.signal })
}

export function storedExamToken(assignmentId: string): string | null {
  try { return sessionStorage.getItem(storeKey(assignmentId)) } catch { return null }
}
export function rememberExamToken(assignmentId: string, t: string) {
  try { sessionStorage.setItem(storeKey(assignmentId), t) } catch { /* memory only */ }
}
export function forgetExamTokens() {
  token = null
  try {
    for (const k of Object.keys(sessionStorage)) if (k.startsWith('web-eval:exam-session:')) sessionStorage.removeItem(k)
  } catch { /* nothing stored */ }
}

/** Query parameter carrying the one-time nonce SEB must hash with the page URL. */
export const NONCE_PARAM = 'exam_nonce'

/**
 * Reads the key hashes SEB computed for the current page (whose URL carries
 * the nonce: the page was loaded with it, so every SEB version hashes it).
 * Outside SEB the hashes are empty strings — the server then logs a
 * "not in Safe Exam Browser" attempt.
 */
export async function readSebKeys(): Promise<{ url: string; configKey: string; browserExamKey: string }> {
  const sec = window.SafeExamBrowser?.security
  // Required on SEB 3.0 for macOS/iOS; harmless on later versions.
  if (sec?.updateKeys) {
    await new Promise<void>(resolve => {
      const t = setTimeout(resolve, 4000)
      sec.updateKeys!(() => { clearTimeout(t); resolve() })
    })
  }
  const u = new URL(window.location.href)
  u.hash = '' // SEB hashes the URL without its fragment
  return {
    url: u.toString(),
    configKey: sec?.configKey || '',
    browserExamKey: sec?.browserExamKey || '',
  }
}

export type GateFailure =
  | 'no_seb' | 'wrong_config' | 'wrong_browser' | 'wrong_network' | 'active_elsewhere' | 'needs_approval' | 'reentry_denied'
  | 'awaiting_admission' | 'marked_absent'
  | 'not_open' | 'closed' | 'already_submitted' | 'not_assigned' | 'bad_challenge' | 'error'

export const GATE_MESSAGES: Record<GateFailure, string> = {
  no_seb: 'This exam can only be opened in Safe Exam Browser, using the .seb file your invigilator gave you. This attempt has been recorded.',
  wrong_config: 'This Safe Exam Browser file is not the one for this exam. Close Safe Exam Browser and open the .seb file your invigilator gave you. This attempt has been recorded.',
  wrong_browser: 'This version of Safe Exam Browser is not allowed for this exam. Ask your invigilator. This attempt has been recorded.',
  wrong_network: 'Connect to the exam-room Wi-Fi to start this exam (not mobile data, a phone hotspot or another network), then press Reload. If you are on the exam-room Wi-Fi, ask your invigilator. This attempt has been recorded.',
  active_elsewhere: 'This exam is already open on another device. If that was you and the other device is closed, wait a minute and press Reload. Otherwise ask your invigilator. This attempt has been recorded.',
  not_open: 'This exam has not opened yet.',
  closed: 'This exam has closed.',
  already_submitted: 'You have already submitted this exam.',
  not_assigned: 'This exam is not assigned to you.',
  bad_challenge: 'The exam check timed out. Press Reload to try again.',
  needs_approval: 'You left the exam, so an invigilator has to let you back in. Raise your hand and stay on this screen: it continues by itself once they approve.',
  reentry_denied: 'The invigilator did not approve re-entry. Raise your hand to speak to them.',
  awaiting_admission: 'Your invigilator has to allow you into this exam. Stay on this screen: it continues by itself once they mark you present.',
  marked_absent: 'You are marked absent for this exam, so it cannot be opened here. If you are in the exam room, raise your hand and ask the invigilator to allow you in. This attempt has been recorded.',
  error: 'Could not start the exam session. Press Reload to try again, or ask your invigilator.',
}
