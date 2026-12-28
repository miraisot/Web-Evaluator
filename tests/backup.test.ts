// Restores a backup made by scripts/db-dump.mjs into an empty database.
import { expect, it } from 'vitest'
import { addAssignment, addProject, addUser, freshDb, readSchema } from './db'

it('schema.sql can be applied twice', async () => {
  const db = await freshDb()
  await db.exec(readSchema())
})

it('a backup restores every row, exactly', async () => {
  // @ts-expect-error plain .mjs script without types
  const { dumpDatabase } = await import('../scripts/db-dump.mjs')
  const from = await freshDb()
  const uid = await addUser(from, 'asha@example.com', { full_name: "Asha O'Neil", uid: 'U1' })
  const a = await addAssignment(from, await addProject(from, { title: 'Exam "A"' }), 'asha@example.com')
  await from.query("insert into public.submissions (assignment_id, student_id, files, submitted_at) values ($1, $2, $3, '2026-01-02T03:04:05Z')",
    [a, uid, { 'index.html': "<p class=\"x\">it's\nfine \\ ok</p>" }])
  await from.query("insert into public.student_roster (email, batch) values ('new@example.com', '2026')")

  const { dataSql, counts } = await dumpDatabase(from, { label: 'test' })
  const to = await freshDb()
  await to.exec(dataSql)

  for (const { table } of counts as { table: string }[]) {
    const rows = async (db: typeof from) => (await db.query<{ r: string }>(`select to_jsonb(t)::text as r from ${table} t order by 1`)).rows
    expect(await rows(to), table).toEqual(await rows(from))
  }
  // The restored database keeps working: new history rows get fresh ids.
  const b = await addAssignment(to, await addProject(to), 'asha@example.com')
  await to.query("insert into public.submissions (assignment_id, student_id, files) values ($1, $2, '{}')", [b, uid])
})
