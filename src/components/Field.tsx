import { cloneElement, ReactElement, ReactNode, useId } from 'react'

/** A labelled input that shows its own error right under it. */
export default function Field({ label, error, hint, children }: { label: ReactNode; error?: string; hint?: ReactNode; children: ReactElement }) {
  const id = useId()
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      {cloneElement(children, { id, 'aria-invalid': error ? true : undefined, 'aria-describedby': error ? `${id}-error` : undefined })}
      {error && <p id={`${id}-error`} role="alert" className="text-xs text-bad mt-1 whitespace-pre-line break-words">{error}</p>}
      {hint && <div className="text-[11px] text-vs-mute mt-1">{hint}</div>}
    </div>
  )
}

/** Moves the cursor to the first field with an error, once it is drawn. */
export function focusFirstError(form: HTMLElement): void {
  requestAnimationFrame(() => form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus())
}

export const isEmail = (s: string) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(s)
