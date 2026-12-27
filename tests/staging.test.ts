// Staging must never reach the live project, and its practice data must fit the schema.
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { stagingEnv } from '../scripts/lib/db-env.mjs'
import { freshDb } from './db'

const env = (ref: string, dbRef = ref, app = 'staging') =>
  `VITE_APP_ENV=${app}\nVITE_SUPABASE_URL=https://${ref}.supabase.co\nSUPABASE_DB_URL=postgresql://postgres.${dbRef}:pw@aws-0-x.pooler.supabase.com:5432/postgres`

it('refuses the live project, by either address, and an unmarked file', () => {
  const live = env('liveproject', 'liveproject', 'production')
  expect(stagingEnv(env('testproject'), live).VITE_SUPABASE_URL).toContain('testproject')
  expect(() => stagingEnv(env('liveproject'), live)).toThrow('live one')
  expect(() => stagingEnv(env('testproject', 'liveproject'), live)).toThrow('live one')
  expect(() => stagingEnv(env('testproject', 'testproject', 'production'), live)).toThrow('VITE_APP_ENV')
  expect(() => stagingEnv('VITE_APP_ENV=staging', live)).toThrow('needs both')
})

it('loads the practice data, twice', async () => {
  const db = await freshDb()
  const seed = readFileSync('supabase/seed_staging.sql', 'utf8')
  await db.exec(seed)
  await db.exec(seed)
  expect((await db.query('select 1 from public.assignments')).rows).toHaveLength(2)
})
