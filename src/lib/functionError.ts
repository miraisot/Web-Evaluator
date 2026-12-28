export type FunctionError = Error & { status?: number; retryAfterMs?: number }

/**
 * The reason an edge function gave. supabase-js itself only says that the
 * answer was "non-2xx".
 */
export async function functionError(error: { message?: string; context?: unknown }, fallback: string): Promise<FunctionError> {
  const err: FunctionError = new Error(error.message || fallback)
  const ctx = error.context as Response | undefined
  if (ctx?.status) {
    err.status = ctx.status
    const wait = Number(ctx.headers.get('retry-after'))
    if (wait > 0) err.retryAfterMs = Math.min(wait, 120) * 1000
    const reason = await ctx.json().then((b: { error?: string }) => b?.error, () => undefined)
    if (reason) err.message = reason
  }
  return err
}
