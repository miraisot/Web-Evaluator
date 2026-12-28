// A throw-away Postgres (PGlite, in this process) with the real
// supabase/schema.sql on top of small stand-ins for what Supabase provides:
// its roles, auth.uid(), and the auth / storage tables. No network, and never
// the live database.
import { readFileSync } from 'node:fs'
import { PGlite, type Transaction } from '@electric-sql/pglite'

const SUPABASE_STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth; create schema storage;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb default '{}');
create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id));
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as
  $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create table auth.mfa_factors (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users(id), status text);
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, created_at timestamptz default now());
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as
  $$ select (string_to_array(name, '/'))[1:cardinality(string_to_array(name, '/')) - 1] $$;
grant usage on schema auth, storage, public to anon, authenticated, service_role;
grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`

export type Db = PGlite

export const readSchema = () => readFileSync('supabase/schema.sql', 'utf8').replace(/\r\n/g, '\n')

export async function freshDb(opts: { schema?: boolean } = {}): Promise<Db> {
  const db = new PGlite()
  await db.exec(SUPABASE_STUB)
  if (opts.schema !== false) await db.exec(readSchema())
  return db
}

export async function addUser(db: Db, email: string, meta: Record<string, string> = {}, admin = false): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    'insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id', [email, meta])
  if (admin) await db.query("update public.profiles set role = 'admin' where id = $1", [rows[0].id])
  return rows[0].id
}

/** Runs `fn` the way the API runs a signed-in person's request ('aal2' = two-factor code entered). */
export function as<T>(db: Db, uid: string | null, fn: (tx: Transaction) => Promise<T>, headers: Record<string, string> = {}, aal: 'aal1' | 'aal2' = 'aal1'): Promise<T> {
  return db.transaction(async tx => {
    await tx.query("select set_config('request.jwt.claim.sub', $1, true), set_config('request.headers', $2, true)",
      [uid ?? '', JSON.stringify(headers)])
    await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, aal })])
    await tx.exec(`set local role ${uid ? 'authenticated' : 'anon'}`)
    return fn(tx)
  })
}

export async function addProject(db: Db, fields: Record<string, unknown> = {}): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    'insert into public.projects (title, project_type, quiz) values ($1, $2, $3) returning id',
    [fields.title ?? 'Exam', fields.project_type ?? 'html', fields.quiz ?? null])
  return rows[0].id
}

/** Window in minutes from now, e.g. [-10, 60] = opened 10 min ago, closes in 60. */
export async function addAssignment(
  db: Db, projectId: string, email: string | null, [from, to]: [number, number] = [-10, 60], fields: Record<string, unknown> = {},
): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into public.assignments (project_id, assignee_email, is_public, starts_at, ends_at, require_admission, attendance_during, results_released)
     values ($1, $2, $3, now() + make_interval(mins => $4), now() + make_interval(mins => $5), $6, $7, $8) returning id`,
    [projectId, email, email === null, from, to, fields.require_admission ?? false, fields.attendance_during ?? false, fields.results_released ?? false])
  return rows[0].id
}
