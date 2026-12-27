import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'

// Remembers what a page showed, so going back to it is instant: the old list
// appears at once and is refreshed behind it. Only in this tab's memory, and
// emptied on sign-out and after a submission.

const kept = new Map<string, unknown>()

/** Like useState, but starts with the value this page had last time. */
export function usePageState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => (kept.has(key) ? kept.get(key) as T : initial))
  useEffect(() => { kept.set(key, value) }, [key, value])
  return [value, setValue]
}

export function forgetPages(): void { kept.clear() }
