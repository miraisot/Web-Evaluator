import { ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { useWindowVirtualizer, type VirtualItem } from '@tanstack/react-virtual'

// Draws only the rows near the screen, however long the list is; 2,000 cards
// at once froze phones. Rows are measured, so they may differ in height.

// Row heights measured last time, so that Back finds the page exactly as tall
// as it was and lands on the same row.
const measured = new Map<string, VirtualItem[]>()

const SHORT = 30 // below this everything is drawn, and Ctrl+F finds it all

export default function VirtualList<T>({ items, render, keyOf, estimate }: {
  items: T[]
  render: (item: T) => ReactNode
  keyOf: (item: T) => string
  /** Usual height of a row in px, including the gap. */
  estimate: number
}) {
  if (items.length <= SHORT) {
    return <div role="list">{items.map(i => <div role="listitem" key={keyOf(i)} className="pb-2">{render(i)}</div>)}</div>
  }
  return <LongList items={items} render={render} keyOf={keyOf} estimate={estimate} />
}

function LongList<T>({ items, render, keyOf, estimate }: { items: T[]; render: (item: T) => ReactNode; keyOf: (item: T) => string; estimate: number }) {
  const box = useRef<HTMLDivElement>(null)
  // Where this list starts on the page. Filters and lists above it move it.
  const [top, setTop] = useState(0)
  useLayoutEffect(() => {
    const now = Math.round((box.current?.getBoundingClientRect().top ?? 0) + window.scrollY)
    if (Math.abs(now - top) > 1) setTop(now)
  })
  const id = `${window.location.pathname} ${keyOf(items[0])}`
  const v = useWindowVirtualizer({
    initialMeasurementsCache: measured.get(id),
    count: items.length, estimateSize: () => estimate, overscan: 8, scrollMargin: top,
    getItemKey: i => keyOf(items[i]),
  })
  useLayoutEffect(() => () => { measured.set(id, v.measurementsCache) }, [id, v])
  return (
    <div ref={box} role="list" className="relative" style={{ height: v.getTotalSize() }}>
      {v.getVirtualItems().map(row => (
        <div key={row.key} role="listitem" aria-setsize={items.length} aria-posinset={row.index + 1}
          data-index={row.index} ref={v.measureElement}
          className="absolute inset-x-0 top-0 pb-2" style={{ transform: `translateY(${row.start - top}px)` }}>
          {render(items[row.index])}
        </div>
      ))}
    </div>
  )
}
