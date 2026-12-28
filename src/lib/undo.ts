import { toast } from './toast'

// "Delete" for things the database can't bring back (removing an assignment
// also removes the students' work). The row disappears at once, but the real
// delete waits until the Undo button is gone. Closing the tab before that
// keeps the row, and the browser asks first.

const UNDO_MS = 8000
const pending = new Set<string>()

function warnBeforeLeaving(e: BeforeUnloadEvent) { e.preventDefault() }

/** Leaves out rows whose delete is still waiting, so a reload of the list can't bring them back. */
export function notDeleted<T extends { id: string }>(rows: T[]): T[] {
  return pending.size ? rows.filter(r => !pending.has(r.id)) : rows
}

export function deleteWithUndo(o: {
  /** One row, or all rows removed together. */
  id: string | string[]
  /** Shown while Undo is possible, e.g. "Assignment removed". */
  text: string
  /** Takes the row off the screen. */
  hide: () => void
  /** Puts it back (Undo pressed, or the delete failed). */
  restore: () => void
  /** The real delete. Resolves to an error message, or null. */
  run: () => Promise<string | null>
}): void {
  const ids = Array.isArray(o.id) ? o.id : [o.id]
  if (ids.some(id => pending.has(id))) return
  ids.forEach(id => pending.add(id))
  window.addEventListener('beforeunload', warnBeforeLeaving)
  const settle = () => {
    ids.forEach(id => pending.delete(id))
    if (!pending.size) window.removeEventListener('beforeunload', warnBeforeLeaving)
  }
  o.hide()
  const timer = setTimeout(async () => {
    const error = await o.run().catch(e => (e as Error).message)
    settle()
    if (error) { o.restore(); toast.error(`Could not delete it: ${error}`) }
  }, UNDO_MS)
  toast.success(o.text, { ms: UNDO_MS - 500, action: { label: 'Undo', run: () => { clearTimeout(timer); settle(); o.restore() } } })
}
