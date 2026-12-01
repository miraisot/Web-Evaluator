import { useMemo } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

marked.setOptions({ gfm: true, breaks: true })

// Exam lockdown: by default links must never navigate away from the portal, so
// every anchor is replaced with plain text (keeps the label, drops the URL).
// A quiz author can opt in per quiz (allowLinks, e.g. a contest quiz that must
// point students at an external site); those links add https:// when no
// scheme is given and open in a new tab.
const SCHEME = /^([a-z][a-z0-9+.-]*:|\/|#|\?)/i
let linksAllowed = false // set around the synchronous sanitize() call below

DOMPurify.addHook('afterSanitizeAttributes', node => {
  if (node.tagName !== 'A') return
  if (!linksAllowed) {
    const span = document.createElement('span')
    span.innerHTML = node.innerHTML
    node.replaceWith(span)
    return
  }
  const href = node.getAttribute('href')
  if (!href) return
  if (!SCHEME.test(href.trim())) node.setAttribute('href', 'https://' + href.trim())
  node.setAttribute('target', '_blank')
  node.setAttribute('rel', 'noopener noreferrer')
})

export default function Markdown({ source, className = '', allowLinks = false }: {
  source: string; className?: string; allowLinks?: boolean
}) {
  const html = useMemo(() => {
    const raw = marked.parse(source || '', { async: false }) as string
    linksAllowed = allowLinks
    try { return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } }) }
    finally { linksAllowed = false }
  }, [source, allowLinks])

  return (
    <div
      className={`prose-md ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
