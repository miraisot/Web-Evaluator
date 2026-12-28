import { Component, ReactNode } from 'react'
import { reportError } from '../lib/errorReports'

const RELOADED_KEY = 'web-eval:chunk-reload'

// After a new version goes live, a tab opened before it asks for page files
// that no longer exist. One reload fetches the new version.
function isMissingChunk(e: Error): boolean {
  return /dynamically imported module|importing a module script failed|module script|preload CSS/i.test(e.message)
}

/** Shows a way out instead of a blank page when something breaks. */
export default class ErrorBoundary extends Component<{ children: ReactNode; /** Only this part of the page broke, e.g. "The preview". */ part?: string }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) { return { error } }

  componentDidCatch(error: Error) {
    if (!isMissingChunk(error)) { reportError(error); return }
    try {
      // At most once a minute, so a file that is really gone can't loop.
      const last = Number(sessionStorage.getItem(RELOADED_KEY)) || 0
      if (Date.now() - last < 60_000) return
      sessionStorage.setItem(RELOADED_KEY, String(Date.now()))
      window.location.reload()
    } catch { /* storage off: the message below stays */ }
  }

  render() {
    if (!this.state.error) return this.props.children
    const { part } = this.props
    if (part) {
      return (
        <div className="p-4 space-y-3 bg-vs-bg text-vs-text text-sm" role="alert">
          <div>{part} stopped working. The rest of the page is fine.</div>
          <button className="btn" onClick={() => this.setState({ error: null })}>Try again</button>
        </div>
      )
    }
    return (
      <div className="min-h-screen grid place-items-center p-6">
        <div className="card max-w-md text-center space-y-4" role="alert">
          <h1 className="text-lg font-semibold">Something went wrong</h1>
          <p className="text-sm text-vs-mute">
            Reload the page to continue. Exam work is kept on this computer and comes back after the reload.
          </p>
          <button className="btn" onClick={() => window.location.reload()}>Reload</button>
        </div>
      </div>
    )
  }
}
