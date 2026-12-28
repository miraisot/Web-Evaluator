// Dates as the admin pages show and enter them.

/** ISO → the value of a datetime-local input. */
export const toLocalInput = (iso: string) => {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** "2h 15m" / "1d 3h" / "45m" */
export const formatDuration = (a: Date, b: Date) => {
  let ms = b.getTime() - a.getTime()
  if (ms <= 0) return ''
  const d = Math.floor(ms / 86_400_000); ms -= d * 86_400_000
  const h = Math.floor(ms / 3_600_000);  ms -= h * 3_600_000
  const m = Math.floor(ms / 60_000)
  return [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean).join(' ') || '< 1m'
}

/** A clear 12-hour format like "Mon, Oct 20, 2026, 12:15 PM" */
export const prettyLocal = (v: string) => {
  if (!v) return ''
  const d = new Date(v)
  if (isNaN(d.getTime())) return ''
  return d.toLocaleString(undefined, {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  })
}

const clock = (d: Date) => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', hour12: true })

/** "10:00 AM → 1:15 PM (3h 15m)"; the closing day is named when it is another one. */
export function timeSpan(startsAt: string, endsAt: string): string {
  const a = new Date(startsAt), b = new Date(endsAt)
  const sameDay = a.toDateString() === b.toDateString()
  return `${clock(a)} → ${sameDay ? clock(b) : prettyLocal(endsAt)} (${formatDuration(a, b)})`
}
