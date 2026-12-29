import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import ErrorBoundary from './components/ErrorBoundary'
import InsidePreview from './components/InsidePreview'
import '@fontsource-variable/outfit'
import './index.css'
import { watchForErrors } from './lib/errorReports'
import { startTheme } from './lib/theme'

watchForErrors()
startTheme()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {window.self !== window.top ? <InsidePreview /> : (
      <BrowserRouter>
        <ErrorBoundary><App /></ErrorBoundary>
      </BrowserRouter>
    )}
  </React.StrictMode>,
)
