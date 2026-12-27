import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Monaco carries its own old copy of DOMPurify (it cleans the editor's
// tooltips). Use the up-to-date package instead. The matching "overrides" in
// package.json only fixes what npm installs, not this copy.
function patchedDomPurify(): Plugin {
  return {
    name: 'monaco-patched-dompurify',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source.endsWith('dompurify/dompurify.js') && importer?.includes('monaco-editor')) {
        return fileURLToPath(new URL('./node_modules/dompurify/dist/purify.es.mjs', import.meta.url))
      }
    },
  }
}

// Shown next to each error report, to tell which version broke.
function release(): string {
  if (process.env.VERCEL_GIT_COMMIT_SHA) return process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7)
  try { return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() } catch { return 'unknown' }
}

export default defineConfig(({ mode }) => {
  // Without .env.staging, Vite would quietly fall back to .env: the live project.
  if (mode === 'staging') {
    const staging = loadEnv(mode, process.cwd(), 'VITE_'), live = loadEnv('production', process.cwd(), 'VITE_')
    if (staging.VITE_APP_ENV !== 'staging' || staging.VITE_SUPABASE_URL === live.VITE_SUPABASE_URL) {
      throw new Error('No staging project is set up: create .env.staging from .env.staging.example, with a project that is not the live one (see README, "Staging").')
    }
  }
  return {
    plugins: [react(), patchedDomPurify()],
    define: { __RELEASE__: JSON.stringify(release()) },
    server: { port: 5173 },
    build: {
      // Safe Exam Browser can carry an older browser engine: keep supporting
      // what Vite 5 did, not only recent browsers.
      target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
      rollupOptions: {
        output: {
          // Libraries change rarely: in files of their own they stay cached
          // when a new version of the app goes live.
          manualChunks(id) {
            if (/node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(id)) return 'react'
            if (/node_modules\/@supabase\//.test(id)) return 'supabase'
          },
        },
      },
    },
  }
})
