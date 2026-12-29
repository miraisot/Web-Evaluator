import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { canFullScreen, enterFullScreen } from '../lib/fullScreen'
import { inSafeExamBrowser } from '../lib/seb'
import { loadModels, openCamera, readFace, uploadStill } from '../lib/proctoring/monitor'

// Shown before the exam opens.
//  1. Integrity notice: what is recorded, and an "I agree" checkbox. The
//     agreement is logged (consent_given), so it can be shown if a malpractice
//     case is disputed.
//  2. Camera-proctored exams only: camera + microphone check. The exam opens
//     once exactly one face has been seen for 2 s; a start photo is taken for
//     the invigilator to compare with later stills.

export interface ProctoringSettings { enabled: boolean; snapshotIntervalS: number }

const RECORDED = [
  'Text pasted from outside the exam is blocked, and the attempt is recorded.',
  'Code that appears without being typed is recorded.',
  'The exam runs in full screen. If you leave it, the exam locks until you return, and the clock keeps running.',
  'Leaving the exam window or full screen, and for how long, is recorded.',
  'Your typing activity and snapshots of your code as it grows are recorded.',
  'A second screen connected to your computer is recorded.',
]
const RECORDED_CAMERA = [
  'Your camera and microphone stay on for the whole exam.',
  'A start photo, and a small photo about every minute and whenever something unusual is detected, are saved for your invigilator.',
  'Your camera is checked on your laptop for: your face not visible, another person, looking away while not typing, a mobile phone, and talking. Only these alerts and the photos are sent: no video or audio recording.',
  'If your camera stops, the exam is hidden until you turn it back on.',
]

const consentKey = (a: string, s: string) => `web-eval:consent:${a}:${s}`

export default function ExamStartCheck({ assignmentId, studentId, title, proctoring, onReady }: {
  assignmentId: string
  studentId: string
  title: string
  proctoring: ProctoringSettings
  onReady: (stream: MediaStream | null) => void
}) {
  const [agreed, setAgreed] = useState(() => {
    try { return localStorage.getItem(consentKey(assignmentId, studentId)) === '1' } catch { return false }
  })
  const [confirmed, setConfirmed] = useState(agreed)
  const [camError, setCamError] = useState<string | null>(null)
  const [camStatus, setCamStatus] = useState('Starting camera…')
  const [attempt, setAttempt] = useState(0)
  const videoRef = useRef<HTMLVideoElement>(null)

  async function confirm() {
    // Now, while this click still counts for the browser.
    if (!inSafeExamBrowser() && canFullScreen()) void enterFullScreen()
    try { localStorage.setItem(consentKey(assignmentId, studentId), '1') } catch { /* fine */ }
    await supabase.rpc('log_client_events', {
      p_assignment: assignmentId,
      p_events: [{ kind: 'consent_given', detail: { camera: proctoring.enabled, notice_version: 2 } }],
    })
    setConfirmed(true)
    if (!proctoring.enabled) onReady(null)
  }

  // Already agreed on this device earlier: go straight on (camera check still runs).
  useEffect(() => {
    if (confirmed && !proctoring.enabled) onReady(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Camera check
  useEffect(() => {
    if (!confirmed || !proctoring.enabled) return
    let cancelled = false
    let handedOff = false
    let stream: MediaStream | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    ;(async () => {
      setCamError(null)
      setCamStatus('Starting camera…')
      try {
        stream = await openCamera()
      } catch (e) {
        if (cancelled) return
        const name = (e as Error).name
        setCamError(name === 'NotAllowedError'
          ? 'Camera or microphone access was refused. Allow both for this exam. In Safe Exam Browser, ask your invigilator: the exam file must allow the camera and microphone.'
          : name === 'NotFoundError'
          ? 'No camera or microphone was found. Connect one and try again.'
          : 'The camera could not start. Close other apps that use the camera (Zoom, Teams, Camera) and try again.')
        return
      }
      if (cancelled) { stream.getTracks().forEach(t => t.stop()); return }
      const v = videoRef.current!
      v.srcObject = stream
      await v.play().catch(() => {})
      setCamStatus('Loading face check…')
      const models = await loadModels()
      if (cancelled) return
      let goodSince: number | null = null
      const startedAt = performance.now()
      timer = setInterval(async () => {
        if (cancelled || v.readyState < 2) return
        const now = performance.now()
        if (!models.face) {
          // Face check unavailable (e.g. blocked model download): the camera and
          // photos still work; the exam may start, and this is logged.
          if (now - startedAt > 3000) { finish() }
          setCamStatus('Face check unavailable on this computer; continuing with photos only.')
          return
        }
        let faces = 0
        try { faces = readFace(models.face, v, now).faces } catch { faces = 0 }
        if (faces === 1) {
          goodSince ??= now
          setCamStatus('Face found: hold still…')
          if (now - goodSince >= 2000) finish()
        } else {
          goodSince = null
          setCamStatus(faces === 0 ? 'Move so your face is clearly visible, with light in front of you.' : 'Only you should be in the camera view.')
        }
      }, 300)
      let done = false
      async function finish() {
        if (done || cancelled) return
        done = true
        if (timer) clearInterval(timer)
        setCamStatus('Taking your start photo…')
        try { await uploadStill(assignmentId, studentId, v, 'registration') } catch { /* not fatal: the exam can still start */ }
        if (!cancelled) { handedOff = true; onReady(stream) }
      }
    })()
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
      // The stream is handed to the exam on success; stop it only if we bail out.
      if (stream && !handedOff) stream.getTracks().forEach(t => t.stop())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed, attempt])

  return (
    <div className="min-h-screen grid place-items-center p-6">
      <div className="card max-w-2xl w-full space-y-4">
        <div>
          <div className="text-xs uppercase tracking-wide text-vs-mute">Before you start</div>
          <h1 className="text-lg font-semibold">{title}</h1>
        </div>

        {!confirmed ? (
          <>
            <div>
              <h2 className="text-sm font-semibold mb-1">Exam integrity notice</h2>
              <ul className="text-sm list-disc pl-5 space-y-1 text-vs-text">
                {[...RECORDED, ...(proctoring.enabled ? RECORDED_CAMERA : [])].map(t => <li key={t}>{t}</li>)}
              </ul>
              <p className="text-xs text-vs-mute mt-2">
                Invigilators review this after the exam. Copying and pasting within your own exam code is normal and is not counted against you.
              </p>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={agreed} onChange={e => setAgreed(e.target.checked)} />
              <span>I have read this notice and agree to these conditions for this exam.</span>
            </label>
            <button className="btn" disabled={!agreed} onClick={() => void confirm()}>
              {proctoring.enabled ? 'Agree and check my camera' : 'Agree and start the exam'}
            </button>
          </>
        ) : proctoring.enabled ? (
          <div className="space-y-3">
            <h2 className="text-sm font-semibold">Camera check</h2>
            <div className="relative w-full max-w-md mx-auto aspect-[4/3] bg-vs-panel rounded overflow-hidden">
              <video ref={videoRef} muted playsInline className="w-full h-full object-cover -scale-x-100" />
            </div>
            {camError
              ? (
                <div className="space-y-2">
                  <p className="text-sm text-bad">{camError}</p>
                  <button className="btn" onClick={() => setAttempt(a => a + 1)}>Try again</button>
                </div>
              )
              : <p className="text-sm text-vs-mute text-center">{camStatus}</p>}
            <p className="text-xs text-vs-mute">
              Sit facing the camera with your face, hands and keyboard in view if you can. Keep your phone away from the desk.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )
}
