// Fills the staging database with practice data (supabase/seed_staging.sql).
//   npm run db:seed:staging
import { readFileSync } from 'node:fs'
import { connectToAppDatabase, fail } from './lib/db-env.mjs'

if (!process.argv.includes('--staging')) fail('Practice data only goes into staging: npm run db:seed:staging')
const { client } = await connectToAppDatabase()
try {
  await client.query(`begin; ${readFileSync('supabase/seed_staging.sql', 'utf8')}; commit;`)
  console.log('Practice projects and assignments are in place. Sign up as student1@example.com to try them.')
} catch (e) {
  fail(`Nothing was changed: ${e.message}`)
} finally {
  await client.end()
}
