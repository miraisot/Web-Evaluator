import type { AttendanceMode } from './types'

// Columns for an attendance mode. attendance_during is only written when the
// database has it (migration_attendance_during.sql) or "During" is picked, so
// assigning keeps working before that migration has run.
export function attendancePatch(mode: AttendanceMode, hasDuringColumn: boolean): { require_admission: boolean; attendance_during?: boolean } {
  return {
    require_admission: mode !== 'off',
    ...(hasDuringColumn || mode === 'during' ? { attendance_during: mode === 'during' } : {}),
  }
}
const DURING_MIGRATION_MSG = 'The database does not support attendance during the exam yet. '
  + 'Run supabase/migration_attendance_during.sql once (it only adds columns and functions; no data is changed), then try again.'
export const explainAssignError = (message: string) => (/attendance_during/.test(message) ? DURING_MIGRATION_MSG : message)
