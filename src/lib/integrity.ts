// Turns the per-student counters in `exam_integrity_summary` into a risk level
// with plain-language reasons. These are signals for a human to review, not
// proof of cheating. Thresholds are deliberately simple so they can be tuned
// after the first exams.

export interface IntegritySummary {
  assignment_id: string
  student_id: string
  pastes: number
  largest_paste: number
  pasted_chars: number
  large_inserts: number
  largest_insert: number
  focus_losses: number
  away_seconds: number
  longest_away_seconds: number
  copies: number
  print_screens: number
  multi_screen: boolean | null
  keystrokes: number
  active_minutes: number
  blocked_no_seb: number
  blocked_wrong_config: number
  blocked_second_device: number
  device_changes: number
  ip_changes: number
  tracked: boolean | null
  blocked_wrong_network?: number
  left_allowed_network?: number
  reentry_requests?: number
  reentries?: number
  reentries_denied?: number
  // camera proctoring + paste blocking + code growth (migration_proctoring.sql)
  proctored?: boolean | null
  snapshot_interval_s?: number
  proctoring_unavailable?: number
  camera_off_events?: number
  camera_off_seconds?: number
  no_face_events?: number
  no_face_seconds?: number
  multiple_faces?: number
  max_faces?: number
  looking_away?: number
  phone_detected?: number
  talking?: number
  consent_given?: boolean | null
  pastes_blocked?: number
  inserted_chars?: number
  internal_pasted_chars?: number
}

/** proctoring_snapshot_stats: stills per student per exam (server upload times). */
export interface SnapshotStats {
  assignment_id: string
  student_id: string
  stills: number
  first_at: string
  last_at: string
  longest_gap_s: number
  has_registration_photo: boolean
}

/** submission_code_growth: final code size vs the starter code. */
export interface CodeGrowth {
  submission_id: string
  assignment_id: string
  student_id: string
  final_chars: number
  starter_chars: number
}

/** Extra evidence beside the event summary (any of it may be missing). */
export interface RiskExtras { stills?: SnapshotStats | null; growth?: CodeGrowth | null }

export type RiskLevel = 'flagged' | 'review' | 'clean' | 'untracked'

export interface Risk { level: RiskLevel; reasons: string[] }

const secs = (s: number) => (s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`)

export const RISK_RULES = {
  flagPasteChars: 300,
  flagInsertChars: 300,
  flagLongestAwaySec: 60,
  flagTotalAwaySec: 180,
  reviewFocusLosses: 3,
  reviewTotalAwaySec: 30,
  // Camera proctoring
  flagNoFaceSec: 60,          // face out of view this long in total
  flagCameraOffSec: 60,
  reviewLookingAway: 3,
  reviewTalking: 2,
  flagStillGapSec: 300,       // older exams with timed photos: no photo for 5 min (or 2.5 intervals)
  // Code that appeared beyond what was typed / pasted / inserted (item: code growth)
  growthMinChars: 800,        // ignore small differences (auto-closing brackets, etc.)
  reviewUnexplained: 0.4,     // share of the new code with no typing behind it
  flagUnexplained: 0.6,
  flagUnexplainedMinChars: 1500,
}

/** A student with this many Flagged exams is marked as a repeat case (Submissions page). */
export const REPEAT_FLAG_THRESHOLD = 2

export function assessRisk(s: IntegritySummary | null | undefined, extras: RiskExtras = {}): Risk {
  // Tracked = the activity tracker or camera proctoring reported from this exam.
  if (!s || !(s.tracked || s.proctored)) {
    // Blocked attempts can exist without tracking (they never got in).
    if (s && (s.blocked_wrong_config || s.blocked_second_device || s.blocked_wrong_network)) {
      return { level: 'flagged', reasons: blockedReasons(s) }
    }
    return { level: 'untracked', reasons: ['No activity data (taken before tracking existed, or never opened).'] }
  }
  const flag: string[] = []
  const review: string[] = []
  const R = RISK_RULES

  if (s.largest_paste >= R.flagPasteChars) flag.push(`Pasted ${s.largest_paste} characters from outside the exam at once (${s.pastes} paste(s), ${s.pasted_chars} chars in total).`)
  else if (s.pastes > 0) review.push(`${s.pastes} paste(s) from outside the exam, ${s.pasted_chars} characters in total.`)

  if (s.largest_insert >= R.flagInsertChars) flag.push(`${s.largest_insert} characters appeared at once without typing or pasting (drag-and-drop or auto-typer).`)
  else if (s.large_inserts > 0) review.push(`${s.large_inserts} large block(s) inserted without typing.`)

  if (s.longest_away_seconds >= R.flagLongestAwaySec || s.away_seconds >= R.flagTotalAwaySec) {
    flag.push(`Left the exam window ${s.focus_losses} time(s), ${secs(s.away_seconds)} in total (longest ${secs(s.longest_away_seconds)}).`)
  } else if (s.focus_losses >= R.reviewFocusLosses || s.away_seconds >= R.reviewTotalAwaySec) {
    review.push(`Left the exam window ${s.focus_losses} time(s), ${secs(s.away_seconds)} in total.`)
  }

  flag.push(...blockedReasons(s))
  if (s.left_allowed_network) flag.push(`Switched to a network outside the exam room ${s.left_allowed_network} time(s) during the exam.`)
  if (s.blocked_no_seb) review.push(`Tried to open the exam outside Safe Exam Browser ${s.blocked_no_seb} time(s).`)
  if (s.copies) review.push(`Copied text from the exam page ${s.copies} time(s).`)
  if (s.multi_screen) review.push('A second screen was connected.')
  if (s.print_screens) review.push(`Pressed Print Screen ${s.print_screens} time(s).`)
  if (s.reentries) review.push(`Left the exam and was let back in by an invigilator ${s.reentries} time(s).`)
  if (s.reentries_denied) review.push(`Asked to re-enter and was refused ${s.reentries_denied} time(s).`)
  else if ((s.reentry_requests ?? 0) > (s.reentries ?? 0)) review.push('Left the exam and asked to re-enter (not approved).')
  if (s.device_changes) review.push(`Moved to another device ${s.device_changes} time(s) during the exam.`)
  if (s.ip_changes) review.push(`Network (IP address) changed ${s.ip_changes} time(s) during the exam.`)
  if (s.pastes_blocked) review.push(`Tried to paste from outside the exam ${s.pastes_blocked} time(s) (blocked).`)

  // Camera proctoring
  if (s.phone_detected) flag.push(`A mobile phone was seen on camera ${s.phone_detected} time(s).`)
  if (s.multiple_faces) flag.push(`Another person was on camera ${s.multiple_faces} time(s) (up to ${s.max_faces} faces).`)
  if ((s.no_face_seconds ?? 0) >= R.flagNoFaceSec) flag.push(`Face not visible on camera for ${secs(s.no_face_seconds ?? 0)} in total (${s.no_face_events} time(s)).`)
  else if (s.no_face_events) review.push(`Face not visible on camera ${s.no_face_events} time(s), ${secs(s.no_face_seconds ?? 0)} in total.`)
  if ((s.camera_off_seconds ?? 0) >= R.flagCameraOffSec) flag.push(`Camera was off for ${secs(s.camera_off_seconds ?? 0)} in total.`)
  else if (s.camera_off_events) review.push(`Camera was off ${s.camera_off_events} time(s), ${secs(s.camera_off_seconds ?? 0)} in total.`)
  if ((s.looking_away ?? 0) >= R.reviewLookingAway) review.push(`Looked away from the screen ${s.looking_away} time(s) while not typing.`)
  if ((s.talking ?? 0) >= R.reviewTalking) review.push(`Talking or speech was picked up ${s.talking} time(s).`)
  if (s.proctoring_unavailable) review.push('The face / phone check could not run on this computer (camera-off checks still ran).')
  const st = extras.stills
  // Only exams that took timed photos (interval_s > 0, older exams) can have a
  // meaningful photo gap; newer exams take photos only at alerts.
  const interval = s.snapshot_interval_s ?? 0
  const gapLimit = Math.max(R.flagStillGapSec, Math.round(2.5 * interval))
  if (s.proctored && st && interval > 0 && st.longest_gap_s >= gapLimit) {
    const line = `No camera photo arrived for ${secs(st.longest_gap_s)} at one point (camera blocked or proctoring switched off).`
    // A wait for re-entry approval also leaves a gap: review rather than flag.
    if (s.reentries) review.push(line + ' The student also left and re-entered the exam.')
    else flag.push(line)
  }
  if (s.proctored && st && !st.has_registration_photo) review.push('No start photo was saved.')

  // Code that appeared without typing behind it
  const g = extras.growth
  if (g) {
    const grew = g.final_chars - g.starter_chars
    const explained = (s.keystrokes ?? 0) + (s.pasted_chars ?? 0) + (s.internal_pasted_chars ?? 0) + (s.inserted_chars ?? 0)
    const unexplained = grew - explained
    if (grew >= R.growthMinChars && unexplained > 0) {
      const share = unexplained / grew
      const line = `About ${unexplained} of the ${grew} characters of new code have no typing or paste behind them (${Math.round(share * 100)}%).`
      if (share >= R.flagUnexplained && unexplained >= R.flagUnexplainedMinChars) flag.push(line)
      else if (share >= R.reviewUnexplained) review.push(line)
    }
  }

  if (flag.length) return { level: 'flagged', reasons: [...flag, ...review] }
  if (review.length) return { level: 'review', reasons: review }
  return { level: 'clean', reasons: [`${s.keystrokes} keystrokes over ${s.active_minutes} active minute(s); nothing unusual.`] }
}

function blockedReasons(s: IntegritySummary): string[] {
  const out: string[] = []
  if (s.blocked_wrong_config) out.push(`Tried to open the exam with a different or edited .seb file ${s.blocked_wrong_config} time(s).`)
  if (s.blocked_second_device) out.push(`Tried to open the exam on a second device ${s.blocked_second_device} time(s) while the first was active.`)
  if (s.blocked_wrong_network) out.push(`Tried to open the exam from outside the exam-room network ${s.blocked_wrong_network} time(s).`)
  return out
}

export const RISK_BADGE: Record<RiskLevel, { label: string; cls: string }> = {
  flagged:   { label: 'Flagged',     cls: 'bg-red-500/10 text-red-300 border-red-500/40' },
  review:    { label: 'Review',      cls: 'bg-amber-500/10 text-amber-300 border-amber-500/40' },
  clean:     { label: 'Clean',       cls: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
  untracked: { label: 'Not tracked', cls: 'border-vs-border text-vs-mute' },
}

export const summaryKey = (assignmentId: string, studentId: string) => `${assignmentId}:${studentId}`
