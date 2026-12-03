// Copies MediaPipe's WebAssembly runtime from node_modules into
// public/mediapipe/, so the app serves it from its own domain (already on the
// Safe Exam Browser allow-list). Runs before `dev` and `build`.
import { cpSync, existsSync, mkdirSync } from 'node:fs'

const from = 'node_modules/@mediapipe/tasks-vision/wasm'
const to = 'public/mediapipe/wasm'
if (!existsSync(from)) {
  console.error(`[mediapipe] ${from} is missing: run npm install`)
  process.exit(1)
}
mkdirSync(to, { recursive: true })
cpSync(from, to, { recursive: true })
console.log(`[mediapipe] copied ${from} -> ${to}`)
