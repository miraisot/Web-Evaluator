// Just enough of supabase-js for the edge functions: tables are
// arrays in `state`, and the signed-in user comes from the Authorization header.
type Row = Record<string, unknown>
export const state = {
  tables: {} as Record<string, Row[]>,
  paused: 0,
  allowed: true,
  aiOn: true,
  reports: [] as boolean[],
  jobs: [] as string[],
  /** Table name → the error reading it gives. */
  broken: {} as Record<string, { code: string }>,
  /** Accounts changed with the admin API. */
  updated: [] as { id: string; change: Row }[],
  updateFails: false,
}

function query(table: string) {
  let rows = state.tables[table] ?? []
  const error = state.broken[table] ?? null
  const q = {
    then: (done: (v: unknown) => void) => done(error ? { data: null, error } : { data: structuredClone(rows), error: null }),
    select: () => q,
    eq: (col: string, v: unknown) => { rows = rows.filter(r => r[col] === v); return q },
    maybeSingle: async () => error ? { data: null, error } : ({ data: rows[0] ? structuredClone(rows[0]) : null, error: null }),
    single: async () => rows[0] ? { data: structuredClone(rows[0]), error: null } : { data: null, error: { message: 'none' } },
    upsert: async (row: Row) => {
      const all = (state.tables[table] ??= [])
      const old = all.find(r => r.submission_id === row.submission_id)
      if (old) Object.assign(old, row); else all.push({ ...row })
      return { error: null }
    },
  }
  return q
}

export function createClient(_url: string, _key: string, opts?: { global?: { headers?: { Authorization?: string } } }) {
  const id = opts?.global?.headers?.Authorization?.replace('Bearer ', '')
  return {
    from: query,
    auth: {
      getUser: async () => ({ data: { user: id && id !== 'expired' ? { id } : null } }),
      admin: { updateUserById: async (user: string, change: Row) => {
        if (state.updateFails) return { error: { code: 'unexpected_failure' } }
        state.updated.push({ id: user, change })
        return { error: null }
      } },
    },
    rpc: async (fn: string, args: Row) => {
      if (fn === 'is_admin') return { data: (state.tables.profiles ?? []).some(p => p.id === id && p.role === 'admin' && !p.codeMissing), error: null }
      if (fn === 'flag_on') return { data: state.aiOn, error: null }
      if (fn === 'take_rate_limit') return { data: state.allowed, error: null }
      if (fn === 'service_paused_for') return { data: state.paused, error: null }
      if (fn === 'track_grading') { state.jobs.push(args.p_result as string); return { data: null, error: null } }
      if (fn === 'report_service') { state.reports.push(args.p_ok as boolean); return { data: null, error: null } }
      return { data: null, error: { code: '42883' } }
    },
  }
}
