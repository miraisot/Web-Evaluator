import { useMemo } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

marked.setOptions({ gfm: true, breaks: true })

// Links: add https:// when no scheme is given, and open in a new tab so a
// click never navigates away from the exam/quiz page.
const SCHEME = /^([a-z][a-z0-9+.-]*:|\/|#|\?)/i
DOMPurify.addHook('afterSanitizeAttributes', node => {
  if (node.tagName !== 'A') return
  const href = node.getAttribute('href')
  if (href && !SCHEME.test(href.trim())) node.setAttribute('href', 'https://' + href.trim())
  if (node.getAttribute('href')) {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer')
  }
})

export default function Markdown({ source, className = '' }: { source: string; className?: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(source || '', { async: false }) as string
    return DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } })
  }, [source])

  return (
    <div
      className={`prose-md ${className}`}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
