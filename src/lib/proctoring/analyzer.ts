// Turns per-frame observations from the camera and microphone into proctoring
// alerts. Pure (no browser APIs), so it can be tested with plain numbers.
//
// Each alert needs its condition to hold for a while (no single-frame
// flicker). An alert "starts" and later "ends" (the event is logged with its
// duration). Every occurrence is logged; the cooldown only limits how often
// the student is warned and a still is taken (`warn` on start).
//
// Differences from a plain face check, to cut false alarms in a coding exam:
//  * looking DOWN while typing is normal (keyboard), so it only counts when
//    the student hasn't typed for a few seconds: that's when a phone in the
//    lap is likely. Looking sideways counts either way.
//  * a phone is only reported when seen in 2 of the last 3 checks.

export type AlertKind = 'no_face' | 'multiple_faces' | 'looking_away' | 'phone_detected' | 'talking'

export interface Observation {
  t: number                 // ms
  faces: number | null      // null = face model not available this frame
  yaw?: number              // -1..1, nose offset from eye centre / eye distance
  lookDown?: number         // 0..1 eye-gaze-down blendshape
  lookSide?: number         // 0..1 eye-gaze-sideways blendshape
  jawOpen?: number          // 0..1
  phone?: number | null     // phone detector score this check; undefined = not checked this frame
  speaking?: boolean        // mic above the adaptive noise floor
  lastKeyAt: number         // ms of the last keystroke anywhere on the page
}

export interface AlertEnd { kind: AlertKind; durationMs: number; detail: Record<string, number | boolean> }

export const THRESHOLDS = {
  noFaceMs: 5000,
  multipleFacesMs: 1500,
  lookingAwayMs: 4000,
  yawAway: 0.35,            // ~30° head turn
  gazeAway: 0.6,
  typingGraceMs: 3000,      // looking down within this long after a key press = keyboard
  phoneScore: 0.5,
  talkingMs: 3000,
  cooldownMs: { no_face: 20000, multiple_faces: 20000, looking_away: 15000, phone_detected: 20000, talking: 30000 } as Record<AlertKind, number>,
}

interface Track { since: number | null; active: boolean; startedAt: number; lastWarn: number; maxFaces: number; maxScore: number; typing: boolean }

export class ProctorAnalyzer {
  private tracks: Record<AlertKind, Track>
  private phoneHits: boolean[] = []

  constructor(private onStart: (k: AlertKind, warn: boolean) => void, private onEnd: (e: AlertEnd) => void) {
    const mk = (): Track => ({ since: null, active: false, startedAt: 0, lastWarn: -Infinity, maxFaces: 0, maxScore: 0, typing: false })
    this.tracks = { no_face: mk(), multiple_faces: mk(), looking_away: mk(), phone_detected: mk(), talking: mk() }
  }

  update(o: Observation) {
    const T = THRESHOLDS
    const faceKnown = o.faces !== null
    const typing = o.t - o.lastKeyAt < T.typingGraceMs
    const sideways = Math.abs(o.yaw ?? 0) > T.yawAway || (o.lookSide ?? 0) > T.gazeAway
    const down = (o.lookDown ?? 0) > T.gazeAway

    this.step('no_face', faceKnown && o.faces === 0, T.noFaceMs, o.t)
    this.step('multiple_faces', faceKnown && (o.faces ?? 0) >= 2, T.multipleFacesMs, o.t, tr => { tr.maxFaces = Math.max(tr.maxFaces, o.faces ?? 0) })
    this.step('looking_away', faceKnown && o.faces === 1 && (sideways || (down && !typing)), T.lookingAwayMs, o.t, tr => { if (typing) tr.typing = true })
    this.step('talking', !!o.speaking, T.talkingMs, o.t)

    if (o.phone !== undefined) {
      this.phoneHits.push((o.phone ?? 0) >= T.phoneScore)
      if (this.phoneHits.length > 3) this.phoneHits.shift()
      const seen = this.phoneHits.filter(Boolean).length >= 2
      // A phone check is ~1/s, so require it immediately (0 ms) once seen twice.
      this.step('phone_detected', seen, 0, o.t, tr => { tr.maxScore = Math.max(tr.maxScore, o.phone ?? 0) })
    }
  }

  /** End any running alert (exam submitted / page closing). */
  flush(t: number) {
    for (const k of Object.keys(this.tracks) as AlertKind[]) this.step(k, false, 0, t)
  }

  private step(kind: AlertKind, cond: boolean, holdMs: number, t: number, extra?: (tr: Track) => void) {
    const tr = this.tracks[kind]
    if (cond) {
      if (tr.since === null) tr.since = t
      if (tr.active) { extra?.(tr); return }
      if (t - tr.since >= holdMs) {
        tr.active = true
        tr.startedAt = tr.since
        tr.maxFaces = 0; tr.maxScore = 0; tr.typing = false
        extra?.(tr)
        const warn = t - tr.lastWarn >= THRESHOLDS.cooldownMs[kind]
        if (warn) tr.lastWarn = t
        this.onStart(kind, warn)
      }
      return
    }
    tr.since = null
    if (!tr.active) return
    tr.active = false
    const detail: Record<string, number | boolean> = {}
    if (kind === 'multiple_faces') detail.faces = tr.maxFaces
    if (kind === 'phone_detected') detail.score = Math.round(tr.maxScore * 100) / 100
    this.onEnd({ kind, durationMs: Math.max(0, Math.round(t - tr.startedAt)), detail })
  }
}
