import type { MyAttendance } from '../lib/types'

// The student's attendance in an exam that takes attendance during the exam
// (assignments.attendance_during). The status comes from the database
// (my_exam_attendance); only Present submissions are counted.

const STYLE: Record<MyAttendance, { icon: string; short: string; cls: string }> = {
  present:  { icon: '🟢', short: 'Present: counted',          cls: 'border-emerald-600/60 bg-emerald-900/30 text-emerald-200' },
  unmarked: { icon: '🟡', short: 'Attendance not marked yet', cls: 'border-amber-600/60 bg-amber-900/30 text-amber-200' },
  absent:   { icon: '🔴', short: 'Marked absent: not counted', cls: 'border-red-600/60 bg-red-900/30 text-red-200' },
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
