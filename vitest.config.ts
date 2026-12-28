import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      // The edge function runs on Deno; its two imports are replaced in tests.
      'jsr:@supabase/functions-js/edge-runtime.d.ts': fileURLToPath(new URL('./tests/fakes/empty.ts', import.meta.url)),
      'jsr:@supabase/supabase-js@2': fileURLToPath(new URL('./tests/fakes/supabase.ts', import.meta.url)),
    },
  },
  test: { include: ['tests/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 60_000 },
})
