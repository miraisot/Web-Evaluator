import type { KeyboardEvent, PointerEvent, RefObject } from 'react'

/**
 * The gap between two panels: drag it, or Tab to it and use the arrow keys.
 * `value` is the share (in %) of the panel on the left, or of the one below.
 */
export default function Splitter({ dir, label, box, value, onChange, min, max }: {
  dir: 'x' | 'y'
  label: string
  box: RefObject<HTMLDivElement>
  value: number
  onChange: (v: number) => void
  min: number
  max: number
}) {
  const set = (v: number) => onChange(Math.min(max, Math.max(min, v)))
  // Captured, so the pointer isn't lost over the page preview.
  const down = (e: PointerEvent<HTMLDivElement>) => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId) }
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const r = box.current?.getBoundingClientRect()
    if (!r || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    set(dir === 'x' ? (e.clientX - r.left) / r.width * 100 : (r.bottom - e.clientY) / r.height * 100)
  }
  const key = (e: KeyboardEvent) => {
    const step = { ArrowLeft: -3, ArrowRight: 3, ArrowUp: 3, ArrowDown: -3 }[e.key]
    if (!step || (dir === 'x') !== /Left|Right/.test(e.key)) return
    e.preventDefault()
    set(value + step)
  }
  return (
    <div role="separator" tabIndex={0} aria-label={label} aria-orientation={dir === 'x' ? 'vertical' : 'horizontal'}
      aria-valuenow={Math.round(value)} aria-valuemin={min} aria-valuemax={max}
      onPointerDown={down} onPointerMove={move} onKeyDown={key}
      className={`group shrink-0 grid place-items-center touch-none ${dir === 'x' ? 'w-2 cursor-col-resize' : 'h-2 cursor-row-resize'}`}>
      <span className={`rounded-full bg-vs-border transition-colors group-hover:bg-vs-accent group-active:bg-vs-accent ${dir === 'x' ? 'h-10 w-0.5' : 'w-10 h-0.5'}`} />
    </div>
  )
}
