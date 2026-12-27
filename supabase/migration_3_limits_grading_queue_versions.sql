-- Migration 3: size and shape limits, failed-grading queue, migration history.
-- Run after migration_indexes_flags_errors_2fa.sql.
--
-- 1. schema_migrations records which of these files this database has. Admin →
--    System shows a warning when the site expects a newer one. From here on
--    every migration is numbered and ends by recording itself.
-- 2. The database refuses data the app would never send: work over 5 MB or not
--    a set of files, an exam that closes before it opens, a project without a
--    title. The page checks most of this too, but a page can be bypassed.
-- 3. Project files: 25 MB each, and only the types listed here.
-- 4. grading_jobs: every AI grading is written down before it starts and
--    removed when it succeeds. What is left failed, or was cut off when the
--    server stopped, and can be retried in Admin → System.
--
-- DATA SAFETY: no existing row is changed or deleted. The new checks are "not
-- valid" on purpose: they apply to rows written from now on. Idempotent; the
-- same SQL is appended to schema.sql.

-- ---------- 1. migration history --------------------------------------------------
create table if not exists public.schema_migrations (
  version integer primary key,
  name text not null,
  applied_at timestamptz not null default now()
);
alter table public.schema_migrations enable row level security;
drop policy if exists schema_migrations_admin_read on public.schema_migrations;
create policy schema_migrations_admin_read on public.schema_migrations for select using ((select public.is_admin()));
revoke all on public.schema_migrations from anon;
revoke insert, update, delete on public.schema_migrations from authenticated;

do $$ begin
  if to_regclass('public.api_rate_limits') is null or to_regclass('public.client_errors') is null then
    raise exception 'Run migration_security_hardening.sql, then migration_indexes_flags_errors_2fa.sql first.';
  end if;
end $$;
insert into public.schema_migrations (version, name) values
  (1, 'security_hardening'), (2, 'indexes_flags_errors_2fa')
on conflict (version) do nothing;

-- ---------- 2. limits ---------------------------------------------------------------
alter table public.submissions       drop constraint if exists work_must_be_files_up_to_5_mb;
alter table public.submission_drafts drop constraint if exists work_must_be_files_up_to_5_mb;
alter table public.assignments       drop constraint if exists must_close_after_it_opens;
alter table public.projects          drop constraint if exists project_title_or_size;
-- Not for drafts the server hands in at the deadline: one oversized draft from
-- before this migration would stop the collection for every student.
alter table public.submissions       add constraint work_must_be_files_up_to_5_mb
  check (auto_collected or (jsonb_typeof(files) = 'object' and octet_length(files::text) <= 5242880)) not valid;
alter table public.submission_drafts add constraint work_must_be_files_up_to_5_mb
  check (jsonb_typeof(files) = 'object' and octet_length(files::text) <= 5242880) not valid;
alter table public.assignments       add constraint must_close_after_it_opens
  check (ends_at > starts_at) not valid;
alter table public.projects          add constraint project_title_or_size
  check (length(btrim(title)) between 1 and 300
     and octet_length(description) <= 2097152
     and octet_length(starter_files::text) <= 5242880) not valid;

-- Sign-up details are typed by anyone: cut them short instead of refusing the account.
create or replace function public.on_profile_trim() returns trigger
language plpgsql set search_path = public as $$
begin
  new.full_name := left(new.full_name, 200);
  new.uid       := left(new.uid, 50);
  new.semester  := left(new.semester, 50);
  new.section   := left(new.section, 50);
  return new;
end $$;
revoke all on function public.on_profile_trim() from public, anon, authenticated;
drop trigger if exists profiles_trim on public.profiles;
create trigger profiles_trim before insert or update on public.profiles
  for each row execute function public.on_profile_trim();

-- ---------- 3. project files: size and type -------------------------------------------
-- Same list as src/lib/uploads.ts (a test compares them).
update storage.buckets set file_size_limit = 26214400, allowed_mime_types = array[
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/svg+xml', 'image/x-icon',
  'font/woff', 'font/woff2', 'font/ttf', 'font/otf',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'video/mp4', 'video/webm',
  'text/css', 'text/javascript', 'application/json', 'text/plain', 'text/csv', 'text/markdown', 'application/pdf'
] where id = 'project-assets';

-- ---------- 4. failed-grading queue ---------------------------------------------------
create table if not exists public.grading_jobs (
  submission_id uuid primary key references public.submissions(id) on delete cascade,
  attempts integer not null default 1,
  error text not null,
  started_at timestamptz not null default now()
);
create index if not exists grading_jobs_started_idx on public.grading_jobs (started_at);
alter table public.grading_jobs enable row level security;
drop policy if exists grading_jobs_admin on public.grading_jobs;
create policy grading_jobs_admin on public.grading_jobs for all
  using ((select public.is_admin())) with check ((select public.is_admin()));
revoke all on public.grading_jobs from anon;

-- p_result: 'start' before grading, 'done' after, anything else = why it failed.
create or replace function public.track_grading(p_submission uuid, p_result text) returns void
language plpgsql volatile security definer set search_path = public as $$
begin
  if p_result = 'done' then
    delete from public.grading_jobs where submission_id = p_submission;
  elsif p_result = 'start' then
    insert into public.grading_jobs as j (submission_id, error)
    values (p_submission, 'The server stopped before grading finished.')
    on conflict (submission_id) do update
      set attempts = j.attempts + 1, error = excluded.error, started_at = now();
  else
    update public.grading_jobs set error = left(p_result, 300) where submission_id = p_submission;
  end if;
end $$;
revoke all on function public.track_grading(uuid, text) from public, anon, authenticated;
grant execute on function public.track_grading(uuid, text) to service_role;

-- A grade saved by hand settles it too.
create or replace function public.on_evaluation_settles_job() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.pending_manual, 0) = 0 then
    delete from public.grading_jobs where submission_id = new.submission_id;
  end if;
  return null;
end $$;
revoke all on function public.on_evaluation_settles_job() from public, anon, authenticated;
drop trigger if exists evaluation_settles_job on public.evaluations;
create trigger evaluation_settles_job after insert or update on public.evaluations
  for each row execute function public.on_evaluation_settles_job();

insert into public.schema_migrations (version, name) values (3, 'limits_grading_queue_versions')
on conflict (version) do nothing;

notify pgrst, 'reload schema';
