// CSV export shared by the admin pages.

/**
 * One CSV cell. Text starting with = + - @ would run as a formula when the
 * file is opened in Excel, and names or answers are typed by students, so such
 * text gets a leading apostrophe. Plain numbers ("-1.5") are left alone.
 */
export function csvCell(v: unknown): string {
  let s = v == null ? '' : String(v)
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function downloadCsv(filename: string, rows: unknown[][]): void {
  // The byte-order mark makes Excel read the file as UTF-8.
  const csv = '\ufeff' + rows.map(r => r.map(csvCell).join(',')).join('\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}
