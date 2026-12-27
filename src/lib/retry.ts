// A dropped request must never look like "there is nothing there": an exam
// page that takes a failed load for "no saved work" starts empty and then
// saves that over the student's real work.

export function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

type Result<T> = { data: T; error: { message: string; code?: string } | null }

// supabase-js already repeats a read that got no answer or a 503, for about
// 7 s. It gives up at once on other server errors and on calls that are not
// reads, so those are repeated here. Past this time it has done its part.
const GIVE_UP_AFTER_MS = 6000

/** Runs a Supabase query, trying again after a pause; throws if it keeps failing. */
export async function withRetry<T>(run: () => PromiseLike<Result<T>>, tries = 3): Promise<T> {
  const started = Date.now()
  for (let attempt = 1; ; attempt++) {
    const { data, error } = await run()
    if (!error) return data
    // Refused by the database or an unknown function: asking again won't help.
    const final = error.code === '42501' || error.code === 'PGRST202'
    if (final || attempt >= tries || Date.now() - started > GIVE_UP_AFTER_MS) throw Object.assign(new Error(error.message), { code: error.code })
    // Twice as long each time, and never the same moment for everybody, so a
    // busy server gets room to recover.
    await sleep(1000 * 2 ** (attempt - 1) * (1 + Math.random() / 2))
  }
}
