import { ReactNode } from 'react'

// What a list shows while it loads, when it fails, and when it is
// empty. Long lists use VirtualList.

/** Grey placeholder cards, the size of the real ones so nothing jumps. */
export function SkeletonList({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-3" role="status" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="card space-y-2">
          <div className="skeleton h-4 w-2/5" />
          <div className="skeleton h-3 w-3/5" />
        </div>
      ))}
    </div>
  )
}

/** A failed load must never look like an empty list. */
export function LoadError({ what, message, onRetry }: { what: string; message: string; onRetry: () => void }) {
  return (
    <div className="card !border-bad/50 space-y-2" role="alert">
      <div className="text-bad text-sm">Could not load {what}: {message}</div>
      <div className="text-xs text-vs-mute">Nothing is lost; only this list failed to load. Check your connection and try again.</div>
      <button type="button" className="btn text-sm" onClick={onRetry}>Try again</button>
    </div>
  )
}

/** Says why the list is empty and what to do next. */
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="card text-center py-8 space-y-2">
      <div className="text-sm font-medium">{title}</div>
      {children && <div className="text-sm text-vs-mute space-y-3">{children}</div>}
    </div>
  )
}
