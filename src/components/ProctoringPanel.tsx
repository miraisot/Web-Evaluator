import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import Dialog from './Dialog'
import { openCamera, startMonitor, type CameraState, type Monitor } from '../lib/proctoring/monitor'
import type { AlertKind } from '../lib/proctoring/analyzer'

// During a camera-proctored exam: a small self-view in the corner (students
// see what is recorded, which also cuts accidental alerts), short warnings
// when an alert starts, and a full-screen lock while the camera is off.

const WARNINGS: Record<AlertKind, string> = {
  no_face: "We can't see your face. Stay in front of the camera.",
  multiple_faces: 'Only you should be visible on camera.',
  looking_away: 'Keep your eyes on the exam.',
  phone_detected: 'A phone was detected. Put it away: this is recorded.',
  talking: "Please don't talk during the exam.",
}

export interface ProctoringPanelHandle { stop(): void; endAlerts(): void }

export default forwardRef<ProctoringPanelHandle, {
  assignmentId: string
  studentId: string
  stream: MediaStream
  snapshotIntervalS: number
  record: (kind: string, detail: Record<string, string | number | boolean>) => void
}>(function ProctoringPanel({ assignmentId, studentId, stream, snapshotIntervalS, record }, ref) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const monitorRef = useRef<Monitor | null>(null)
  const [camera, setCamera] = useState<CameraState>('on')
  const [warning, setWarning] = useState<string | null>(null)
  const [restarting, setRestarting] = useState(false)
  const [restartError, setRestartError] = useState<string | null>(null)
  const recordRef = useRef(record)
  recordRef.current = record

  // Ends proctoring and turns the camera off (called when the exam is submitted).
  useImperativeHandle(ref, () => ({
    stop: () => { monitorRef.current?.stop({ releaseCamera: true }); monitorRef.current = null },
    endAlerts: () => { monitorRef.current?.endAlerts() },
  }), [])
  const streamRef = useRef(stream)

  useEffect(() => {
    const v = videoRef.current!
    const current = streamRef.current
    v.srcObject = current
    void v.play().catch(() => {})
    let warnTimer: ReturnType<typeof setTimeout> | null = null
    const m = startMonitor({
      assignmentId, studentId, stream: current, video: v, snapshotIntervalS,
      record: (k, d) => recordRef.current(k, d),
      onWarning: k => {
        setWarning(WARNINGS[k])
        if (warnTimer) clearTimeout(warnTimer)
        warnTimer = setTimeout(() => setWarning(null), 6000)
      },
      onCameraState: setCamera,
    })
    monitorRef.current = m
    let mounted = true
    return () => {
      mounted = false
      if (warnTimer) clearTimeout(warnTimer)
      streamRef.current = m.currentStream()
      m.stop() // keeps the camera: React may mount this panel again right away
      monitorRef.current = null
      // Really gone (not re-mounted on the next tick): turn the camera off.
      setTimeout(() => { if (!mounted && !monitorRef.current) streamRef.current.getTracks().forEach(t => t.stop()) }, 0)
    }
    // One monitor per exam page; the stream is swapped in place on restart.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function restart() {
    setRestarting(true); setRestartError(null)
    try {
      const s = await openCamera()
      monitorRef.current?.replaceStream(s)
    } catch {
      setRestartError('The camera is still unavailable. Check it is connected and not used by another app, then try again. If it keeps failing, raise your hand.')
    }
    setRestarting(false)
  }

  return (
    <>
      <div className="fixed bottom-3 left-3 z-40 w-36 rounded overflow-hidden border border-vs-border bg-vs-panel shadow-lg" title="Camera proctoring: only you should be in view">
        <video ref={videoRef} muted playsInline className="w-full aspect-[4/3] object-cover -scale-x-100" />
        <div className="flex items-center gap-1 px-1.5 py-0.5 text-[10px] bg-vs-panel">
          <span className={`inline-block h-1.5 w-1.5 rounded-full ${camera === 'on' ? 'bg-ok' : 'bg-bad'}`} />
          <span className="text-vs-mute">{camera === 'on' ? 'Camera on' : 'Camera off'}</span>
        </div>
      </div>

      {warning && camera === 'on' && (
        <div className="fixed bottom-3 left-44 z-40 max-w-sm rounded border border-warn/50 bg-vs-panel px-3 py-2 text-sm text-warn shadow-lg" role="alert">
          {warning}
        </div>
      )}

      {camera === 'off' && (
        <Dialog label="Your camera is off" className="z-[70] bg-vs-shade/90 grid place-items-center p-6">
          <div className="card max-w-md text-center space-y-3">
            <div className="text-4xl">📷</div>
            <h1 className="text-lg font-semibold">Your camera is off</h1>
            <p className="text-sm text-vs-mute">
              The exam is hidden until your camera is back on. This is recorded. Your work is saved.
            </p>
            {restartError && <p className="text-sm text-bad">{restartError}</p>}
            <button className="btn" disabled={restarting} onClick={() => void restart()}>
              {restarting ? 'Starting…' : 'Turn camera back on'}
            </button>
          </div>
        </Dialog>
      )}
    </>
  )
})
