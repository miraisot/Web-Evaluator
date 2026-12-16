// Camera + microphone proctoring on the student's laptop.
//
// MediaPipe (on-device; nothing but events and small stills leave the
// laptop): FaceLandmarker for faces / head turn / gaze / mouth, and an
// ObjectDetector limited to "cell phone". A Web Audio analyser for speech.
// The decisions are in ./analyzer.ts. Stills (JPEG, 320x240) go to the private
// `proctoring` bucket only when an alert starts and when the camera comes back
// on (plus the start photo from the pre-exam check); no timed photos, to save
// storage. If the models can't load, camera-off detection still runs.

import { FaceLandmarker, FilesetResolver, ObjectDetector } from '@mediapipe/tasks-vision'
import { supabase } from '../supabase'
import { ProctorAnalyzer, type AlertKind } from './analyzer'

const WASM_BASE = '/mediapipe/wasm' // copied from node_modules (scripts/copy-mediapipe-wasm.mjs)
const MODEL_BASE = (import.meta.env.VITE_PROCTORING_MODEL_BASE as string | undefined)
  || 'https://storage.googleapis.com/mediapipe-models'
const FACE_MODEL = `${MODEL_BASE}/face_landmarker/face_landmarker/float16/1/face_landmarker.task`
const PHONE_MODEL = `${MODEL_BASE}/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite`

// Every 600 ms is plenty: the shortest alert threshold is 1.5 s (analyzer.ts),
// and each face pass is the heaviest recurring job on a student's machine.
const FACE_EVERY_MS = 600
const PHONE_EVERY_MS = 1000
const FROZEN_MS = 5000 // no new video frames for this long = camera stopped

export type CameraState = 'starting' | 'on' | 'off'
export interface Models { face: FaceLandmarker | null; phone: ObjectDetector | null }

let modelsPromise: Promise<Models> | null = null
/** Loads both models once per page (shared by the pre-exam check and the exam). */
export function loadModels(): Promise<Models> {
  if (!modelsPromise) {
    modelsPromise = (async () => {
      const files = await FilesetResolver.forVisionTasks(WASM_BASE)
      const make = async <T,>(fn: (delegate: 'GPU' | 'CPU') => Promise<T>) => {
        try { return await fn('GPU') } catch { return await fn('CPU') }
      }
      const [face, phone] = await Promise.all([
        make(delegate => FaceLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: FACE_MODEL, delegate },
          runningMode: 'VIDEO', numFaces: 3, outputFaceBlendshapes: true,
        })).catch(() => null),
        make(delegate => ObjectDetector.createFromOptions(files, {
          baseOptions: { modelAssetPath: PHONE_MODEL, delegate },
          runningMode: 'VIDEO', scoreThreshold: 0.3, maxResults: 3, categoryAllowlist: ['cell phone'],
        })).catch(() => null),
      ])
      return { face, phone }
    })().catch(() => ({ face: null, phone: null }))
  }
  return modelsPromise
}

export async function openCamera(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
    audio: { echoCancellation: true, noiseSuppression: true },
  })
}

interface FaceReading { faces: number; yaw?: number; lookDown?: number; lookSide?: number; jawOpen?: number }

/** One face-model reading of the current video frame. */
export function readFace(face: FaceLandmarker, video: HTMLVideoElement, now: number): FaceReading {
  const r = face.detectForVideo(video, now)
  const faces = r.faceLandmarks.length
  if (faces !== 1) return { faces }
  const lm = r.faceLandmarks[0]
  // Head turn: nose tip (1) offset from the midpoint of the outer eye corners
  // (33, 263), relative to the eye distance. ~0 facing the camera.
  const l = lm.at(33), rgt = lm.at(263), nose = lm.at(1)
  let yaw: number | undefined
  if (l && rgt && nose) {
    const eyeDist = Math.hypot(rgt.x - l.x, rgt.y - l.y) || 1
    yaw = (nose.x - (l.x + rgt.x) / 2) / eyeDist
  }
  const bs = new Map((r.faceBlendshapes.at(0)?.categories || []).map(c => [c.categoryName, c.score]))
  const g = (k: string) => bs.get(k) ?? 0
  return {
    faces, yaw,
    lookDown: (g('eyeLookDownLeft') + g('eyeLookDownRight')) / 2,
    lookSide: Math.max((g('eyeLookOutLeft') + g('eyeLookInRight')) / 2, (g('eyeLookInLeft') + g('eyeLookOutRight')) / 2),
    jawOpen: g('jawOpen'),
  }
}

export interface MonitorOptions {
  assignmentId: string
  studentId: string
  stream: MediaStream
  video: HTMLVideoElement            // a <video> already playing `stream`
  snapshotIntervalS: number
  record: (kind: string, detail: Record<string, string | number | boolean>) => void
  onWarning: (kind: AlertKind) => void
  onCameraState: (s: CameraState) => void
}

export interface Monitor {
  /** Swap in a new stream after the student turns the camera back on. */
  replaceStream(stream: MediaStream): void
  snapshot(reason: string): Promise<void>
  /** Log any alert still running (before submitting); checking continues. */
  endAlerts(): void
  /** Stop checking. `releaseCamera` also turns the camera off (end of exam). */
  stop(opts?: { releaseCamera?: boolean }): void
  /** The stream currently in use (it changes after a camera restart). */
  currentStream(): MediaStream
}

export async function uploadStill(assignmentId: string, studentId: string, video: HTMLVideoElement, reason: string) {
  if (!video.videoWidth) return
  const canvas = document.createElement('canvas')
  canvas.width = 320; canvas.height = 240
  canvas.getContext('2d')?.drawImage(video, 0, 0, 320, 240)
  const blob = await new Promise<Blob | null>(res => canvas.toBlob(res, 'image/jpeg', 0.6))
  if (!blob) return
  const safe = reason.replace(/[^a-z_]/g, '').slice(0, 32) || 'routine'
  await supabase.storage.from('proctoring')
    .upload(`${assignmentId}/${studentId}/${Date.now()}-${safe}.jpg`, blob, { contentType: 'image/jpeg', upsert: false })
}

export function startMonitor(o: MonitorOptions): Monitor {
  let stopped = false
  let stream = o.stream
  let lastKeyAt = -Infinity
  let cameraState: CameraState = 'on'
  let offSince: number | null = null
  let lastFrameTime = -1, lastFrameChange = performance.now()
  let lastPhoneCheck = 0
  const lastStill: Record<string, number> = {}

  const onKey = () => { lastKeyAt = performance.now() }
  document.addEventListener('keydown', onKey, true)

  // --- microphone level (speech vs. an adaptive noise floor) ---
  let audioCtx: AudioContext | null = null
  let analyser: AnalyserNode | null = null
  let floor = 0.01
  const buf = new Float32Array(1024)
  const attachMic = (s: MediaStream) => {
    try {
      audioCtx?.close().catch(() => {})
      if (!s.getAudioTracks().length) { audioCtx = null; analyser = null; return }
      audioCtx = new AudioContext()
      analyser = audioCtx.createAnalyser()
      analyser.fftSize = 1024
      audioCtx.createMediaStreamSource(s).connect(analyser)
    } catch { audioCtx = null; analyser = null }
  }
  attachMic(stream)
  const speaking = (): boolean | undefined => {
    if (!analyser) return undefined
    analyser.getFloatTimeDomainData(buf)
    let sum = 0
    for (const v of buf) sum += v * v
    const rms = Math.sqrt(sum / buf.length)
    floor = rms < floor ? rms : floor * 0.995 + rms * 0.005 // falls fast, rises slowly
    return rms > Math.max(0.02, floor * 3)
  }

  const snapshot = async (reason: string) => {
    try { await uploadStill(o.assignmentId, o.studentId, o.video, reason) } catch { /* next one will retry */ }
  }

  const analyzer = new ProctorAnalyzer(
    (kind, warn) => {
      if (!warn) return
      o.onWarning(kind)
      const now = Date.now()
      if (now - (lastStill[kind] ?? 0) > 15_000) { lastStill[kind] = now; void snapshot(kind) }
    },
    e => o.record(e.kind, { duration_ms: e.durationMs, ...e.detail }),
  )

  // --- camera on/off ---
  const setCamera = (s: CameraState) => {
    if (s === cameraState) return
    const now = performance.now()
    if (s === 'off') offSince = now
    if (s === 'on' && offSince !== null) {
      o.record('camera_off', { duration_ms: Math.round(now - offSince) })
      offSince = null
      void snapshot('camera_restored')
    }
    cameraState = s
    o.onCameraState(s)
  }
  const watchTracks = (s: MediaStream) => {
    for (const t of s.getVideoTracks()) {
      t.addEventListener('ended', () => setCamera('off'))
      t.addEventListener('mute', () => setCamera('off'))
      t.addEventListener('unmute', () => setCamera('on'))
    }
  }
  watchTracks(stream)

  let models: Models = { face: null, phone: null }
  loadModels().then(m => {
    if (stopped) return
    models = m
    if (!m.face || !m.phone) o.record('proctoring_unavailable', { face: !!m.face, phone: !!m.phone } as unknown as Record<string, boolean>)
  })

  const tick = () => {
    if (stopped) return
    const v = o.video
    const now = performance.now()
    if (v.currentTime !== lastFrameTime) { lastFrameTime = v.currentTime; lastFrameChange = now }
    const live = stream.getVideoTracks().some(t => t.readyState === 'live' && t.enabled)
    if (!live || now - lastFrameChange > FROZEN_MS) setCamera('off')
    else if (cameraState === 'off' && live && now - lastFrameChange < 1000) setCamera('on')
    if (cameraState !== 'on' || v.readyState < 2) return

    let reading: FaceReading | null = null
    if (models.face) { try { reading = readFace(models.face, v, now) } catch { reading = null } }
    let phone: number | null | undefined
    if (models.phone && now - lastPhoneCheck >= PHONE_EVERY_MS) {
      lastPhoneCheck = now
      try {
        const r = models.phone.detectForVideo(v, now)
        phone = Math.max(0, ...r.detections.map(d => d.categories.at(0)?.score ?? 0))
      } catch { phone = null }
    }
    analyzer.update({
      t: now,
      faces: reading ? reading.faces : null,
      yaw: reading?.yaw, lookDown: reading?.lookDown, lookSide: reading?.lookSide, jawOpen: reading?.jawOpen,
      phone, speaking: speaking(), lastKeyAt,
    })
  }
  const timer = setInterval(tick, FACE_EVERY_MS)
  // No routine (timed) photos: only the start photo, alert photos and
  // camera-restored photos are taken. interval_s 0 tells the risk badge to
  // skip the photo-gap check for this exam.
  o.record('proctoring_started', { camera: true, interval_s: 0 } as unknown as Record<string, boolean>)

  return {
    replaceStream(s) {
      stream.getTracks().forEach(t => t.stop())
      stream = s
      o.video.srcObject = s
      void o.video.play().catch(() => {})
      watchTracks(s)
      attachMic(s)
      lastFrameChange = performance.now()
    },
    snapshot,
    endAlerts() { analyzer.flush(performance.now()) },
    currentStream: () => stream,
    stop(opts) {
      if (opts?.releaseCamera) stream.getTracks().forEach(t => t.stop())
      if (stopped) return
      stopped = true
      clearInterval(timer)
      document.removeEventListener('keydown', onKey, true)
      analyzer.flush(performance.now())
      if (offSince !== null) o.record('camera_off', { duration_ms: Math.round(performance.now() - offSince) })
      audioCtx?.close().catch(() => {})
    },
  }
}
