import { supabase } from './supabase'
import { withRetry } from './retry'

// Removing an assignment or a project also deletes the students' work for it,
// for good. So the work is counted first, and the admin is told the number.

/** How many students handed in work, or have it saved, for these assignments. */
export async function countWork(assignmentIds: string[]): Promise<{ submitted: number; drafts: number }> {
  const count = async (table: 'submissions' | 'submission_drafts') => {
    let n = 0
    for (let i = 0; i < assignmentIds.length; i += 100) {
      n += await withRetry(async () => {
        const { count: found, error } = await supabase.from(table)
          .select('assignment_id', { count: 'exact', head: true }).in('assignment_id', assignmentIds.slice(i, i + 100))
        // HEAD answers carry no error text.
        if (error || found === null) return { data: 0, error: { message: error?.message || 'the server did not answer', code: error?.code } }
        return { data: found, error: null }
      })
    }
    return n
  }
  const [submitted, drafts] = await Promise.all([count('submissions'), count('submission_drafts')])
  return { submitted, drafts }
}

/** Asks before a removal. With students' work in it, the word has to be typed. */
export function confirmRemoval(what: string, work: { submitted: number; drafts: number }, live = false): boolean {
  const running = live ? 'THIS TEST IS RUNNING RIGHT NOW.\n\n' : ''
  if (!work.submitted && !work.drafts) return confirm(`${running}Remove ${what}? No student has any work in it yet.`)
  const lost = [work.submitted && `${work.submitted} submission(s) with their marks`, work.drafts && `${work.drafts} saved draft(s)`].filter(Boolean).join(' and ')
  return prompt(`${running}Remove ${what}?\n\nThis also deletes ${lost}, for good.\n\nType DELETE to continue.`)?.trim().toUpperCase() === 'DELETE'
}
