/** First stop of the Tab key: jumps over the header to the page's <main id="main" tabIndex={-1}>. */
export default function SkipLink() {
  return (
    <a href="#main" className="skip-link" onClick={e => {
      e.preventDefault()
      document.getElementById('main')?.focus()
    }}>Skip to content</a>
  )
}
