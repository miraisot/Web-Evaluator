import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { usePageState } from '../../lib/pageState'
import { fetchAll } from '../../lib/fetchAll'
import { useDebounced } from '../../lib/useDebounced'
import { functionError } from '../../lib/functionError'
import { toast } from '../../lib/toast'
import { EmptyState, LoadError, SkeletonList } from '../../components/ListStates'
import Dialog from '../../components/Dialog'
import VirtualList from '../../components/VirtualList'
import type { Profile } from '../../lib/types'

type Student = Pick<Profile, 'id' | 'email' | 'full_name' | 'uid' | 'campus' | 'semester' | 'section'>

/**
 * Every word must be found somewhere: "asha ju" finds Asha at JU. A single
 * letter only counts at the start of a word ("section c").
 */
export function matches(s: Student, query: string): boolean {
  const text = [s.full_name, s.email, s.uid, s.campus, s.section && `section ${s.section}`].filter(Boolean).join(' ').toLowerCase()
  return query.toLowerCase().split(/\s+/).every(w => (w.length === 1 ? ` ${text}`.includes(` ${w}`) : text.includes(w)))
}

export default function Students() {
  const [rows, setRows] = usePageState<Student[]>('students.rows', [])
  const [query, setQuery] = usePageState('students.query', '')
  const [campus, setCampus] = usePageState('students.campus', '')
  const [loading, setLoading] = useState(rows.length === 0)
  const [error, setError] = useState<string | null>(null)
  const [resetting, setResetting] = useState<Student | null>(null)
  const search = useDebounced(query, 150)

  const load = useCallback(async () => {
    setError(null)
    try {
      setRows(await fetchAll<Student>((from, to) => supabase.from('profiles')
        .select('id, email, full_name, uid, campus, semester, section').eq('role', 'student')
        .order('full_name', { ascending: true }).order('id', { ascending: true }).range(from, to)))
    } catch (e) { setError((e as Error).message) }
    setLoading(false)
  }, [setRows])
  useEffect(() => { void load() }, [load])

  const campuses = useMemo(() => [...new Set(rows.flatMap(r => r.campus ? [r.campus as string] : []))].sort(), [rows])
  const shown = useMemo(() => rows.filter(r => (!campus || r.campus === campus) && matches(r, search)), [rows, campus, search])

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-lg font-semibold">Students</h1>
        <p className="text-sm text-vs-mute">Someone forgot their password? Find them and give them a temporary one.</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input className="input sm:max-w-xs !py-1.5" type="search" aria-label="Search students" placeholder="Search name, email, UID…" value={query} onChange={e => setQuery(e.target.value)} />
        <select className="input !w-auto !py-1.5" aria-label="Filter by campus" value={campus} onChange={e => setCampus(e.target.value)}>
          <option value="">All campuses</option>
          {campuses.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        {!loading && <span className="text-sm text-vs-mute sm:ml-auto">{shown.length} student{shown.length === 1 ? '' : 's'}</span>}
      </div>

      {error && <LoadError what="students" message={error} onRetry={() => { setLoading(rows.length === 0); void load() }} />}
      {loading ? <SkeletonList rows={6} /> : shown.length === 0 && !error && (rows.length > 0 ? (
        <EmptyState title="No students match">
          <p>Only students who have signed up are listed.</p>
          <button className="btn-ghost" onClick={() => { setQuery(''); setCampus('') }}>Show all students</button>
        </EmptyState>
      ) : <EmptyState title="No students yet"><p>Students appear here once they have signed up.</p></EmptyState>)}
      {shown.length > 0 && (
        <VirtualList items={shown} keyOf={s => s.id} estimate={76} render={s => (
          <div className="card !py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="font-medium break-words">{s.full_name || s.email}</div>
              <div className="text-xs text-vs-mute flex flex-wrap gap-x-3 break-all">
                <span>{s.email}</span>
                {s.uid && <span>UID: {s.uid}</span>}
                {s.campus && <span>{s.campus}</span>}
                {s.section && <span>Section {s.section}</span>}
                {s.semester && <span>Sem {s.semester}</span>}
              </div>
            </div>
            <button className="btn-ghost shrink-0 self-start sm:self-auto" aria-label={`Reset password of ${s.full_name || s.email}`} onClick={() => setResetting(s)}>Reset password</button>
          </div>
        )} />
      )}
      {resetting && <ResetDialog key={resetting.id} student={resetting} onClose={() => setResetting(null)} />}
    </div>
  )
}

function ResetDialog({ student, onClose }: { student: Student; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [password, setPassword] = useState<string | null>(null)
  const name = student.full_name || student.email

  async function reset() {
    setBusy(true); setError(null)
    // Not retried by itself: a lost answer may still have set a password.
    const { data, error: failed } = await supabase.functions.invoke('reset-student-password', { body: { student_id: student.id } })
    const made = (data as { password?: string } | null)?.password
    if (failed || !made) {
      const e = await functionError(failed ?? {}, 'The password could not be reset.')
      setError(e.status ? e.message : 'No answer from the server. Check your connection and press the button again: only the newest temporary password works.')
    } else setPassword(made)
    setBusy(false)
  }

  async function copy() {
    try { await navigator.clipboard.writeText(password!); toast.success('Copied.') }
    catch { toast.error('Could not copy. Select the password and copy it by hand.') }
  }

  // While it is running, or while the password is on screen, a stray click
  // outside must not close the window.
  return (
    <Dialog label="Reset password" onClose={busy || password ? undefined : onClose} className="z-50 bg-vs-shade/70 grid place-items-center p-4">
      <div className="card w-full max-w-md space-y-4">
        <div>
          <h2 className="font-semibold">{password ? 'Temporary password' : 'Reset password?'}</h2>
          <p className="text-sm text-vs-mute break-words">{name}{student.full_name ? ` · ${student.email}` : ''}</p>
        </div>
        {password ? (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <output className="font-mono text-xl tracking-wide select-all rounded border border-vs-border bg-vs-bg px-3 py-2">{password}</output>
              <button className="btn-ghost" onClick={() => void copy()}>Copy</button>
            </div>
            <ul className="list-disc pl-5 space-y-1 text-sm">
              <li>Give it only to this student. It is shown just this once.</li>
              <li>They sign in with it, then choose their own password.</li>
            </ul>
            <div className="flex justify-end"><button className="btn" onClick={onClose}>Done</button></div>
          </>
        ) : (
          <>
            <ul className="list-disc pl-5 space-y-1 text-sm">
              <li>The old password stops working at once, also in the placement portal.</li>
              <li>The student is signed out on every device. If they are in an exam right now, they have to sign in again.</li>
              <li>Make sure it really is this student who is asking.</li>
            </ul>
            {error && <div className="text-sm text-bad" role="alert">{error}</div>}
            <div className="flex justify-end gap-2">
              <button className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
              <button className="btn" disabled={busy} onClick={() => void reset()}>{busy ? 'Resetting…' : 'Set temporary password'}</button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  )
}
