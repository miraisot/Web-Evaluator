import type { MyAttendance } from '../lib/types'

// The student's attendance in an exam that takes attendance during the exam
// (assignments.attendance_during). The status comes from the database
// (my_exam_attendance); only Present submissions are counted.

const STYLE: Record<MyAttendance, { icon: string; short: string; cls: string }> = {
  present:  { icon: '🟢', short: 'Present: counted',          cls: 'border-ok/50 bg-ok/10 text-ok' },
  unmarked: { icon: '🟡', short: 'Attendance not marked yet', cls: 'border-warn/50 bg-warn/10 text-warn' },
  absent:   { icon: '🔴', short: 'Marked absent: not counted', cls: 'border-bad/50 bg-bad/10 text-bad' },
}

export function attendanceSentence(s: MyAttendance): string {
  if (s === 'present') return 'Attendance: Present. Your submission will be counted.'
  if (s === 'absent') return 'Attendance: Marked absent. Your submission will not be counted. If you are in the exam room, raise your hand and ask the invigilator to mark you present.'
  return 'Attendance: not marked yet. The invigilator will mark you during the exam. Only students marked Present are counted.'
}

export default function AttendanceBadge({ status }: { status: MyAttendance }) {
  const s = STYLE[status]
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs whitespace-nowrap ${s.cls}`}
      title={attendanceSentence(status)}
      role="status"
      aria-live="polite"
    >
      <span aria-hidden>{s.icon}</span>
      {s.short}
    </span>
  )
}
