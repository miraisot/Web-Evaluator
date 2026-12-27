import { useEffect, useState } from 'react'
import { toast } from '../lib/toast'
import { LoadError } from './ListStates'
import Dialog from './Dialog'
import { supabase } from '../lib/supabase'

// Admin: the photos taken during one student's camera-proctored exam, from
// the private `proctoring` bucket (signed links valid for 1 hour). The start
// photo first, then photos taken when an alert started, then routine photos.

interface Still { path: string; url: string; at: Date; reason: string }

const REASONS: Record<string, string> = {
  registration: 'Start photo',
  routine: 'Routine',
  no_face: 'Face not visible',
  multiple_faces: 'Another person',
  looking_away: 'Looking away',
  phone_detected: 'Phone seen',
  talking: 'Talking',
  camera_restored: 'Camera back on',
}

export default function CameraEvidence({ assignmentId, studentId }: { assignmentId: string; studentId: string }) {
  const [stills, setStills] = useState<Still[] | null>(null)
  const [showRoutine, setShowRoutine] = useState(false)
  const [open, setOpen] = useState<Still | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const folder = `${assignmentId}/${studentId}`

  async function load() {
    const { data: files, error } = await supabase.storage.from('proctoring').list(folder, { limit: 1000, sortBy: { column: 'name', order: 'asc' } })
    if (error) { setFailed(error.message); return }
    setFailed(null)
    if (!files?.length) { setStills([]); return }
    const paths = files.map(f => `${folder}/${f.name}`)
    const { data: signed, error: signError } = await supabase.storage.from('proctoring').createSignedUrls(paths, 3600)
    if (signError) { setFailed(signError.message); return }
    setStills((signed || []).flatMap(s => {
      if (!s.signedUrl || !s.path) return []
      const m = s.path.match(/\/(\d{13})-([a-z_]+)\.jpg$/)
      return [{ path: s.path, url: s.signedUrl, at: new Date(Number(m?.[1] ?? 0)), reason: m?.[2] ?? 'routine' }]
    }))
  }
  useEffect(() => { void load() /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [assignmentId, studentId])

  async function removeAll() {
    if (!stills?.length) return
    if (!confirm(`Permanently delete all ${stills.length} photos for this student and exam? This cannot be undone. Do this only after any review or appeal is finished.`)) return
    const { error } = await supabase.storage.from('proctoring').remove(stills.map(s => s.path))
    if (error) return toast.error(error.message)
    void load()
  }

  if (failed) return <LoadError what="the photos" message={failed} onRetry={() => { setFailed(null); void load() }} />
  if (stills === null) return <div className="text-xs text-vs-mute">Loading photos…</div>
  if (!stills.length) return <div className="text-xs text-vs-mute">No camera photos for this exam.</div>

  const start = stills.filter(s => s.reason === 'registration')
  const alerts = stills.filter(s => s.reason !== 'registration' && s.reason !== 'routine')
  const routine = stills.filter(s => s.reason === 'routine')
  const thumb = (s: Still, big = false) => (
    <button key={s.path} onClick={() => setOpen(s)} className={`text-left ${big ? 'w-48' : 'w-32'}`}>
      <img src={s.url} alt={`${REASONS[s.reason] ?? s.reason} at ${s.at.toLocaleTimeString()}`} loading="lazy"
        className={`w-full aspect-[4/3] object-cover rounded border ${s.reason === 'routine' || s.reason === 'registration' ? 'border-vs-border' : 'border-bad/60'}`} />
      <div className="text-[11px] text-vs-mute">{REASONS[s.reason] ?? s.reason} · {s.at.toLocaleTimeString()}</div>
    </button>
  )

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-3 items-start">
        {start.map(s => thumb(s, true))}
        <div className="text-xs text-vs-mute self-center">
          {stills.length} photo(s): {alerts.length} at alerts, {routine.length} routine.
          <br />Compare the start photo with later photos to check it is the same person.
        </div>
      </div>
      {alerts.length > 0 && (
        <div>
          <div className="text-xs font-semibold mb-1">Photos taken when an alert started</div>
          <div className="flex flex-wrap gap-2">{alerts.map(s => thumb(s))}</div>
        </div>
      )}
      <div>
        <button className="btn-ghost text-xs" onClick={() => setShowRoutine(v => !v)}>
          {showRoutine ? 'Hide' : 'Show'} routine photos ({routine.length})
        </button>
        {showRoutine && <div className="flex flex-wrap gap-2 mt-1">{routine.map(s => thumb(s))}</div>}
      </div>
      <button className="btn-ghost text-xs text-bad" onClick={() => void removeAll()}>Delete all photos for this exam…</button>

      {open && (
        <Dialog label="Camera photo" onClose={() => setOpen(null)}>
          <div className="max-w-2xl w-full space-y-2">
            <img src={open.url} alt="Camera photo" className="w-full rounded" />
            <div className="flex justify-between text-sm">
              <span>{REASONS[open.reason] ?? open.reason} · {open.at.toLocaleString()}</span>
              <button className="btn-ghost" onClick={() => setOpen(null)}>Close ✕</button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}
