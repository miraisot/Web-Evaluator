-- =====================================================================
-- Web Eval - Supabase schema
-- Run in Supabase SQL editor. Idempotent-ish: drops & recreates policies.
-- =====================================================================

-- ---------- Tables ---------------------------------------------------

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text unique not null,
  role text not null default 'student' check (role in ('student','admin')),
  full_name text,
  campus text check (campus in ('Hi-Tech', 'RGIB', 'JU')),
  semester text,
  section text,
  created_at timestamptz default now()
);
-- Add columns if an older schema is already in place
alter table public.profiles add column if not exists full_name text;
alter table public.profiles add column if not exists campus text;
alter table public.profiles add column if not exists semester text;
alter table public.profiles add column if not exists section text;
alter table public.profiles add column if not exists uid text;   -- university ID from signup
alter table public.profiles add column if not exists batch text; -- e.g. '2025', '2026'

-- Pre-registration list used to assign to a whole campus/batch before
-- students sign up. See supabase/migration_roster.sql for details.
create table if not exists public.student_roster (
  email text primary key,
  name  text,
  uid   text,
  campus text check (campus in ('Hi-Tech', 'RGIB', 'JU')),
  batch  text not null,
  created_at timestamptz not null default now()
);
create index if not exists student_roster_campus_batch_idx
  on public.student_roster (campus, batch);
create index if not exists student_roster_batch_idx
  on public.student_roster (batch);

create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text not null default '',
  starter_files jsonb not null default jsonb_build_object(
    'index.html', E'<!doctype html>\n<html>\n<head>\n  <link rel="stylesheet" href="styles.css"/>\n</head>\n<body>\n  <h1>Hello</h1>\n  <script src="script.js"></script>\n</body>\n</html>',
    'styles.css', E'body { font-family: system-ui; }',
    'script.js', E'// your JS here'
  ),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz default now()
);
alter table public.projects add column if not exists expected_output_url text;
alter table public.projects add column if not exists expected_output_path text;
alter table public.projects add column if not exists project_type text not null default 'html'
  check (project_type in ('html', 'react'));
alter table public.projects add column if not exists category text not null default 'Assignments'
  check (category in ('Assignments', 'Bi-Weekly', 'Mid-Term'));
-- Admin-curated reference / documentation shown to students in the Solve
-- sidebar. Markdown. Kept inside the app on purpose so it works under Safe
-- Exam Browser without widening the URL allow-list.
alter table public.projects add column if not exists reference_md text;

create table if not exists public.project_assets (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade not null,
  name text not null,
  storage_path text not null,
  public_url text not null,
  content_type text,
  size_bytes bigint,
  created_at timestamptz default now()
);

create table if not exists public.assignments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid references public.projects(id) on delete cascade not null,
  assignee_email text,   -- null when is_public = true
  is_public boolean not null default false,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz default now(),
  check (is_public or assignee_email is not null)
);
alter table public.assignments add column if not exists is_public boolean not null default false;
alter table public.assignments alter column assignee_email drop not null;
-- Replace the old composite unique (null emails break unique constraints) with
-- two partial unique indexes: one per (project, email) for private, and one
-- "only one public row per project".
alter table public.assignments drop constraint if exists assignments_project_id_assignee_email_key;
create unique index if not exists assignments_project_email_uniq
  on public.assignments (project_id, lower(assignee_email))
  where assignee_email is not null;
create unique index if not exists assignments_project_public_uniq
  on public.assignments (project_id) where is_public = true;
create index if not exists assignments_email_idx on public.assignments (lower(assignee_email));

create table if not exists public.submissions (
  id uuid primary key default gen_random_uuid(),
  assignment_id uuid references public.assignments(id) on delete cascade not null,
  student_id uuid references public.profiles(id) on delete cascade not null,
  files jsonb not null,
  submitted_at timestamptz default now()
);
create index if not exists submissions_assignment_idx on public.submissions (assignment_id);
-- One submission per student per assignment
create unique index if not exists submissions_one_per_student on public.submissions (assignment_id, student_id);
-- true when the server turned a leftover draft into this submission
alter table public.submissions add column if not exists auto_collected boolean not null default false;

-- Admin's grading of a submission. One evaluation per submission.
-- scores is a free-form jsonb (e.g. { correctness: 8, design: 7, code_quality: 9 })
-- so the rubric can evolve without migrations.
create table if not exists public.evaluations (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid references public.submissions(id) on delete cascade not null unique,
  scores jsonb not null default '{}'::jsonb,
  total numeric not null default 0,
  max_total numeric not null default 30,
  feedback text not null default '',
  -- Per-criterion feedback keyed by rubric key, e.g.
  -- {"correctness":"...","design":"...","code_quality":"..."}
  feedback_by_criterion jsonb not null default '{}'::jsonb,
  graded_by uuid references public.profiles(id) on delete set null,
  graded_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Keep an older deployed table in sync (idempotent).
alter table public.evaluations
  add column if not exists feedback_by_criterion jsonb not null default '{}'::jsonb;
create index if not exists evaluations_submission_idx on public.evaluations (submission_id);

-- Server-side autosave of in-progress work. Survives browser/device changes.
-- Row is upserted on every change (debounced client-side) and deleted on submit.
create table if not exists public.submission_drafts (
  assignment_id uuid references public.assignments(id) on delete cascade not null,
  student_id uuid references public.profiles(id) on delete cascade not null,
  files jsonb not null,
  folders jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (assignment_id, student_id)
);

-- ---------- Helpers --------------------------------------------------

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles where id = auth.uid() and role = 'admin'
  );
$$;

create or replace function public.current_email() returns text
language sql stable security definer set search_path = public as $$
  select lower(email) from public.profiles where id = auth.uid();
$$;

-- Auto-create profile row on signup, pulling the extra fields the client
-- supplied via supabase.auth.signUp({ options: { data: {...} } }).
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
declare r public.student_roster%rowtype;
begin
  select * into r from public.student_roster where lower(email) = lower(new.email);
  insert into public.profiles (id, email, full_name, uid, campus, semester, section, batch)
  values (
    new.id,
    lower(new.email),
    coalesce(nullif(new.raw_user_meta_data->>'full_name', ''), r.name),
    coalesce(nullif(trim(new.raw_user_meta_data->>'uid'), ''), r.uid),
    coalesce(nullif(new.raw_user_meta_data->>'campus', ''), r.campus),
    nullif(new.raw_user_meta_data->>'semester', ''),
    nullif(new.raw_user_meta_data->>'section', ''),
    coalesce(nullif(new.raw_user_meta_data->>'batch', ''), r.batch)
  )
  on conflict (id) do nothing;
  return new;
end; $$;

-- Backfill UIDs entered at signup before the uid column existed.
update public.profiles p
set uid = nullif(trim(u.raw_user_meta_data->>'uid'), '')
from auth.users u
where u.id = p.id and p.uid is null and nullif(trim(u.raw_user_meta_data->>'uid'), '') is not null;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- RLS ------------------------------------------------------

alter table public.profiles           enable row level security;
alter table public.student_roster     enable row level security;
alter table public.projects           enable row level security;
alter table public.project_assets     enable row level security;
alter table public.assignments        enable row level security;
alter table public.submissions        enable row level security;
alter table public.submission_drafts  enable row level security;
alter table public.evaluations        enable row level security;

-- profiles
drop policy if exists profiles_self_read   on public.profiles;
drop policy if exists profiles_self_update on public.profiles;
drop policy if exists profiles_admin_read  on public.profiles;
drop policy if exists profiles_admin_write on public.profiles;
create policy profiles_self_read   on public.profiles for select using (id = auth.uid());
create policy profiles_self_update on public.profiles for update
  using (id = auth.uid())
  with check (id = auth.uid() and role = (select role from public.profiles where id = auth.uid()));
create policy profiles_admin_read  on public.profiles for select using (public.is_admin());
create policy profiles_admin_write on public.profiles for update using (public.is_admin()) with check (public.is_admin());

-- student_roster
drop policy if exists roster_admin_all on public.student_roster;
drop policy if exists roster_self_read on public.student_roster;
create policy roster_admin_all on public.student_roster
  for all using (public.is_admin()) with check (public.is_admin());
create policy roster_self_read on public.student_roster
  for select using (lower(email) = public.current_email());

-- projects (admin RW; students read only if they have an active-or-future assignment)
drop policy if exists projects_admin_all      on public.projects;
drop policy if exists projects_assigned_read  on public.projects;
create policy projects_admin_all on public.projects for all using (public.is_admin()) with check (public.is_admin());
create policy projects_assigned_read on public.projects for select using (
  exists (
    select 1 from public.assignments a
    where a.project_id = projects.id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      -- Hidden until the exam opens, so nobody can read their problem early.
      and now() >= a.starts_at
  )
);

-- project_assets (same visibility as parent project)
drop policy if exists assets_admin_all     on public.project_assets;
drop policy if exists assets_assigned_read on public.project_assets;
create policy assets_admin_all on public.project_assets for all using (public.is_admin()) with check (public.is_admin());
create policy assets_assigned_read on public.project_assets for select using (
  exists (
    select 1 from public.assignments a
    where a.project_id = project_assets.project_id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
  )
);

-- assignments
drop policy if exists assignments_admin_all on public.assignments;
drop policy if exists assignments_self_read on public.assignments;
create policy assignments_admin_all on public.assignments for all using (public.is_admin()) with check (public.is_admin());
create policy assignments_self_read on public.assignments for select using (
  is_public or lower(assignee_email) = public.current_email()
);

-- submissions
drop policy if exists submissions_admin_read on public.submissions;
drop policy if exists submissions_self_read  on public.submissions;
drop policy if exists submissions_self_write on public.submissions;
create policy submissions_admin_read on public.submissions for select using (public.is_admin());
create policy submissions_self_read  on public.submissions for select using (student_id = auth.uid());
-- 30-second grace window on the upper bound so auto-submits fired exactly at
-- the deadline aren't rejected due to clock drift between client and server.
create policy submissions_self_write on public.submissions for insert with check (
  student_id = auth.uid()
  and exists (
    select 1 from public.assignments a
    where a.id = submissions.assignment_id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
      and now() <= a.ends_at + interval '30 seconds'
  )
);

-- submission_drafts (student RW own draft, admin read, within the assignment window)
drop policy if exists drafts_self_rw      on public.submission_drafts;
drop policy if exists drafts_admin_read   on public.submission_drafts;
create policy drafts_self_rw on public.submission_drafts
  for all
  using (student_id = auth.uid())
  with check (
    student_id = auth.uid()
    and exists (
      select 1 from public.assignments a
      where a.id = submission_drafts.assignment_id
        and (a.is_public or lower(a.assignee_email) = public.current_email())
        and now() <= a.ends_at + interval '30 seconds'
    )
  );
create policy drafts_admin_read on public.submission_drafts for select using (public.is_admin());

-- evaluations: admin RW, student may read their own grade
drop policy if exists evaluations_admin_all   on public.evaluations;
drop policy if exists evaluations_self_read   on public.evaluations;
create policy evaluations_admin_all on public.evaluations
  for all using (public.is_admin()) with check (public.is_admin());
create policy evaluations_self_read on public.evaluations for select using (
  exists (
    select 1 from public.submissions s
    where s.id = evaluations.submission_id and s.student_id = auth.uid()
  )
);

-- ---------- Server-side auto-submit ---------------------------------
-- The browser auto-submits only while the Solve page is open at the deadline.
-- This collects every draft left behind (laptop closed, crash, reboot, no
-- network) into a submission once the deadline has passed, so the last
-- autosave (saved every ~3 s) always arrives. Students who already
-- submitted keep their submission.
create or replace function public.collect_expired_drafts() returns integer
language plpgsql security definer set search_path = public as $$
declare collected integer;
begin
  -- 1 minute: past the 30-second grace the draft and submission policies allow.
  insert into public.submissions (assignment_id, student_id, files, submitted_at, auto_collected)
  select d.assignment_id, d.student_id, d.files, d.updated_at, true
  from public.submission_drafts d
  join public.assignments a on a.id = d.assignment_id
  where now() > a.ends_at + interval '1 minute'
  on conflict (assignment_id, student_id) do nothing;
  get diagnostics collected = row_count;

  delete from public.submission_drafts d
  using public.assignments a
  where a.id = d.assignment_id and now() > a.ends_at + interval '1 minute';

  return collected;
end; $$;
revoke all on function public.collect_expired_drafts() from public, anon, authenticated;

-- Run it every minute with pg_cron. Re-running replaces the job (same name).
-- A failure here only skips the schedule (with a notice); the rest of this
-- file still applies. Alternative: Dashboard → Integrations → Cron.
do $$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    raise notice 'pg_cron is not available here: drafts will not be auto-collected.';
    return;
  end if;
  create extension if not exists pg_cron with schema pg_catalog;
  grant usage on schema cron to postgres;
  grant all privileges on all tables in schema cron to postgres;
  perform cron.schedule('collect-expired-drafts', '* * * * *', 'select public.collect_expired_drafts()');
exception when others then
  raise notice 'Could not schedule draft collection (%). Enable pg_cron under Dashboard → Integrations → Cron and run this file again.', sqlerrm;
end $$;

-- ---------- Storage bucket for assets --------------------------------
-- Run once; safe to re-run.
insert into storage.buckets (id, name, public)
values ('project-assets', 'project-assets', true)
on conflict (id) do nothing;

-- Admin can write / overwrite / remove project-assets; anyone can read.
drop policy if exists "assets public read"   on storage.objects;
drop policy if exists "assets admin write"   on storage.objects;
drop policy if exists "assets admin update"  on storage.objects;
drop policy if exists "assets admin delete"  on storage.objects;
create policy "assets public read" on storage.objects for select
  using (bucket_id = 'project-assets');
create policy "assets admin write" on storage.objects for insert
  with check (bucket_id = 'project-assets' and public.is_admin());
create policy "assets admin update" on storage.objects for update
  using (bucket_id = 'project-assets' and public.is_admin())
  with check (bucket_id = 'project-assets' and public.is_admin());
create policy "assets admin delete" on storage.objects for delete
  using (bucket_id = 'project-assets' and public.is_admin());

-- ---------- MERN Assignment Support ---------------------------------
-- Adds `project_type` to projects, and submission-type columns to submissions.
-- All changes are additive and backwards compatible: existing rows auto-migrate
-- to `project_type = 'live_preview'` and `submission_type = 'code'`.

alter table public.projects
  add column if not exists project_type text not null default 'live_preview';
-- Guard the allowed values. Dropped-and-recreated so re-running the schema
-- replaces an older constraint if we ever extend the enum.
alter table public.projects drop constraint if exists projects_project_type_check;
alter table public.projects
  add constraint projects_project_type_check
  check (project_type in ('html','react','quiz','live_preview','code_review','external_link'));

alter table public.submissions
  add column if not exists submission_type text not null default 'code';
alter table public.submissions drop constraint if exists submissions_submission_type_check;
alter table public.submissions
  add constraint submissions_submission_type_check
  check (submission_type in ('code','external_link'));

alter table public.submissions add column if not exists repo_url text;
alter table public.submissions add column if not exists deployed_url text;
alter table public.submissions add column if not exists notes text;

-- Shape sanity: an external_link submission needs at least a repo_url.
alter table public.submissions drop constraint if exists submissions_external_link_shape;
alter table public.submissions
  add constraint submissions_external_link_shape
  check (
    submission_type <> 'external_link'
    or repo_url is not null
  );

-- Existing RLS policies on submissions do NOT inspect submission shape
-- (only time window + ownership), so they already cover both types. No
-- policy change is required.

-- ---------- Quiz support -------------------------------------------
-- Same as supabase/migration_quiz.sql (see its header for the data layout).

-- 'quiz' joins the allowed project types. The older 'live_preview' /
-- 'code_review' / 'external_link' values stay allowed so nothing breaks.
alter table public.projects drop constraint if exists projects_project_type_check;
alter table public.projects
  add constraint projects_project_type_check
  check (project_type in ('html','react','quiz','live_preview','code_review','external_link'));

-- { "questions": [ { "id", "type": "single"|"multiple"|"paragraph",
--                    "prompt" (markdown), "points", "options": [{ "id", "text" }] } ] }
alter table public.projects add column if not exists quiz jsonb;

-- Answer key kept out of `projects`, because students can read their
-- assigned project rows. answers = { "<questionId>": { "correct": ["<optionId>"], "model_answer": "..." } }
create table if not exists public.quiz_answer_keys (
  project_id uuid primary key references public.projects(id) on delete cascade,
  answers jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.quiz_answer_keys enable row level security;
drop policy if exists quiz_keys_admin_all on public.quiz_answer_keys;
create policy quiz_keys_admin_all on public.quiz_answer_keys
  for all using (public.is_admin()) with check (public.is_admin());

-- Number of answers (paragraph questions) still waiting for a human grade.
alter table public.evaluations add column if not exists pending_manual integer not null default 0;

-- Scores one quiz submission. Single / multiple choice questions are scored
-- from the key (multiple = all-or-nothing: exactly the correct set). A wrong
-- answer scores -negative when the question sets "negative" (negative
-- marking); an unanswered question always scores 0. Scores a grader (or the
-- AI) already gave to paragraph questions are kept. No-op for non-quiz
-- submissions.
create or replace function public.grade_quiz_submission(p_submission_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  s record;
  q jsonb;
  qid text;
  pts numeric;
  neg numeric;
  given text[];
  correct text[];
  answer_key jsonb;
  prev jsonb;
  new_scores jsonb := '{}'::jsonb;
  total_pts numeric := 0;
  max_pts numeric := 0;
  pending integer := 0;
begin
  select sub.files, p.id as project_id, p.project_type, p.quiz
    into s
  from public.submissions sub
  join public.assignments a on a.id = sub.assignment_id
  join public.projects p on p.id = a.project_id
  where sub.id = p_submission_id;
  if not found or s.project_type <> 'quiz' then return; end if;

  select answers into answer_key from public.quiz_answer_keys where project_id = s.project_id;
  answer_key := coalesce(answer_key, '{}'::jsonb);
  select scores into prev from public.evaluations where submission_id = p_submission_id;
  prev := coalesce(prev, '{}'::jsonb);

  for q in select value from jsonb_array_elements(coalesce(s.quiz->'questions', '[]'::jsonb)) loop
    qid := q->>'id';
    pts := coalesce(nullif(q->>'points', '')::numeric, 1);
    max_pts := max_pts + pts;

    if q->>'type' = 'paragraph' then
      if prev ? qid then
        new_scores := new_scores || jsonb_build_object(qid, prev->qid);
        total_pts := total_pts + coalesce((prev->>qid)::numeric, 0);
      elsif coalesce(btrim(s.files->>qid), '') = '' then
        -- Left blank: nothing to read, scores 0 without a grader.
        new_scores := new_scores || jsonb_build_object(qid, 0);
      else
        pending := pending + 1;
      end if;
      continue;
    end if;

    select coalesce(array_agg(x order by x), '{}') into given
      from unnest(string_to_array(coalesce(s.files->>qid, ''), ',')) as x where x <> '';
    select coalesce(array_agg(x order by x), '{}') into correct
      from jsonb_array_elements_text(coalesce(answer_key->qid->'correct', '[]'::jsonb)) as x;

    neg := greatest(coalesce(nullif(q->>'negative', '')::numeric, 0), 0);

    if cardinality(correct) > 0 and given = correct then
      new_scores := new_scores || jsonb_build_object(qid, pts);
      total_pts := total_pts + pts;
    elsif cardinality(correct) > 0 and cardinality(given) > 0 and neg > 0 then
      -- Answered and wrong, with negative marking on this question.
      new_scores := new_scores || jsonb_build_object(qid, -neg);
      total_pts := total_pts - neg;
    else
      new_scores := new_scores || jsonb_build_object(qid, 0);
    end if;
  end loop;

  insert into public.evaluations
    (submission_id, scores, total, max_total, feedback, feedback_by_criterion, pending_manual, graded_at, updated_at)
  values
    (p_submission_id, new_scores, total_pts, max_pts, '', '{}'::jsonb, pending, now(), now())
  on conflict (submission_id) do update
    set scores = excluded.scores,
        total = excluded.total,
        max_total = excluded.max_total,
        pending_manual = excluded.pending_manual,
        updated_at = now();
end; $$;
revoke all on function public.grade_quiz_submission(uuid) from public, anon, authenticated;

-- Auto-grade on every new submission (manual submit, browser auto-submit and
-- the server's collect_expired_drafts). A grading error must never block
-- the submission itself, so it is caught and logged.
create or replace function public.on_submission_grade_quiz() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    perform public.grade_quiz_submission(new.id);
  exception when others then
    raise warning 'quiz auto-grade failed for submission %: %', new.id, sqlerrm;
  end;
  return new;
end; $$;
revoke all on function public.on_submission_grade_quiz() from public, anon, authenticated;

drop trigger if exists submissions_grade_quiz on public.submissions;
create trigger submissions_grade_quiz
  after insert on public.submissions
  for each row execute function public.on_submission_grade_quiz();

-- Re-score every submission of a quiz after the admin edits the questions
-- or the key. Paragraph grades are kept. Admin only. Returns the count.
create or replace function public.regrade_quiz_project(p_project_id uuid) returns integer
language plpgsql security definer set search_path = public as $$
declare
  sid uuid;
  n integer := 0;
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;
  for sid in
    select sub.id from public.submissions sub
    join public.assignments a on a.id = sub.assignment_id
    where a.project_id = p_project_id
  loop
    perform public.grade_quiz_submission(sid);
    n := n + 1;
  end loop;
  return n;
end; $$;
revoke all on function public.regrade_quiz_project(uuid) from public, anon;
grant execute on function public.regrade_quiz_project(uuid) to authenticated;

-- ---------- Promote a first admin -----------------------------------
-- After signing up, run this in SQL editor with your email:
--   update public.profiles set role = 'admin' where email = 'you@example.com';

-- =====================================================================
-- Safe Exam Browser gate (same as migration_seb_gate.sql)
-- =====================================================================
-- Safe Exam Browser gate (exam-integrity plan, step 3).
--
-- An assignment with seb_config_id set can only be taken from an exam session
-- opened by `start_exam_session`, which checks the Config Key hash that the
-- Safe Exam Browser computes for the page (JS API: SafeExamBrowser.security).
-- A normal browser, or SEB started with any other/edited .seb file, gets no
-- session, and then the database hides the problem and refuses drafts and
-- submissions. Every start, refusal and takeover is written to exam_events.
--
-- The session token travels in the `x-exam-session` request header; RLS
-- reads it from PostgREST's request.headers. Only its SHA-256 is stored.
--
-- Assignments without seb_config_id behave exactly as before.
-- Idempotent; the same SQL is appended to schema.sql.

-- ---------- tables ----------------------------------------------------------

create table if not exists public.seb_configs (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  -- Config Key(s) of the hand-out .seb file(s) (64 hex chars each, from the
  -- SEB config tool). More than one when there are variants, e.g. a macOS
  -- file without the content filter. Any of them is accepted.
  config_keys text[] not null check (cardinality(config_keys) > 0),
  -- Optional allow-list of Browser Exam Keys (pins SEB version/build).
  -- Empty = any SEB build that loads this exact config is accepted.
  browser_exam_keys text[] not null default '{}',
  created_at timestamptz not null default now()
);

alter table public.assignments
  add column if not exists seb_config_id uuid references public.seb_configs(id) on delete restrict;
create index if not exists assignments_seb_config_idx on public.assignments (seb_config_id) where seb_config_id is not null;

-- One-time nonces: put into the page URL before SEB computes its key hash,
-- so a captured hash can't be replayed.
create table if not exists public.exam_challenges (
  nonce text primary key,
  assignment_id uuid not null references public.assignments(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  expires_at timestamptz not null
);

create table if not exists public.exam_sessions (
  id uuid primary key default gen_random_uuid(),
  assignment_id uuid not null references public.assignments(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  token_hash text not null unique,
  status text not null default 'active' check (status in ('active', 'ended', 'revoked')),
  started_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  ended_at timestamptz,
  end_reason text,
  ip text,
  user_agent text
);
create index if not exists exam_sessions_lookup_idx on public.exam_sessions (assignment_id, student_id, status);

create table if not exists public.exam_events (
  id bigint generated always as identity primary key,
  assignment_id uuid references public.assignments(id) on delete cascade,
  student_id uuid references public.profiles(id) on delete cascade,
  session_id uuid references public.exam_sessions(id) on delete set null,
  kind text not null,
  detail jsonb not null default '{}'::jsonb,
  ip text,
  user_agent text,
  created_at timestamptz not null default now()
);
create index if not exists exam_events_assignment_idx on public.exam_events (assignment_id, created_at desc);
create index if not exists exam_events_created_idx on public.exam_events (created_at desc);

alter table public.seb_configs     enable row level security;
alter table public.exam_challenges enable row level security;
alter table public.exam_sessions   enable row level security;
alter table public.exam_events     enable row level security;

drop policy if exists seb_configs_admin_all  on public.seb_configs;
drop policy if exists exam_sessions_admin    on public.exam_sessions;
drop policy if exists exam_sessions_admin_up on public.exam_sessions;
drop policy if exists exam_events_admin_read on public.exam_events;
create policy seb_configs_admin_all on public.seb_configs
  for all using (public.is_admin()) with check (public.is_admin());
create policy exam_sessions_admin on public.exam_sessions
  for select using (public.is_admin());
-- Admin "Release" (ends a session so the student can start again elsewhere).
create policy exam_sessions_admin_up on public.exam_sessions
  for update using (public.is_admin()) with check (public.is_admin());
create policy exam_events_admin_read on public.exam_events
  for select using (public.is_admin());
-- exam_challenges: no policies, only the security-definer functions use it.

-- ---------- helpers ---------------------------------------------------------

create or replace function public.request_header(p_name text) returns text
language sql stable set search_path = public as $$
  select (nullif(current_setting('request.headers', true), '')::json) ->> lower(p_name)
$$;

create or replace function public.sha256_hex(p text) returns text
language sql immutable set search_path = public as $$
  select encode(sha256(convert_to(p, 'UTF8')), 'hex')
$$;

create or replace function public.request_ip() returns text
language sql stable set search_path = public as $$
  select coalesce(
    public.request_header('cf-connecting-ip'),
    split_part(coalesce(public.request_header('x-forwarded-for'), ''), ',', 1),
    ''
  )
$$;

-- True when this student has a live exam session for the assignment and the
-- request carries the token of that session, or of their active / submitted
-- session of another part of the same sitting (same SEB config, started at
-- most 6 hours before this part opens). See migration_exam_session_same_sitting.sql
-- and migration_exam_session_same_sitting_window.sql.
create or replace function public.exam_session_ok(p_assignment uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1
    from public.exam_sessions s
    join public.assignments a on a.id = s.assignment_id
    where s.assignment_id = p_assignment
      and s.student_id = auth.uid()
      and s.status = 'active'
      and now() <= a.ends_at + interval '2 minutes'
      and exists (
        select 1
        from public.exam_sessions t
        join public.assignments ta on ta.id = t.assignment_id
        where t.student_id = auth.uid()
          and t.token_hash = public.sha256_hex(coalesce(public.request_header('x-exam-session'), ''))
          and (t.id = s.id
               or (t.status in ('active', 'ended')
                   and a.seb_config_id is not null
                   and ta.seb_config_id = a.seb_config_id
                   and t.started_at >= a.starts_at - interval '6 hours'
                   and t.started_at <= a.ends_at))
      )
  )
$$;
revoke all on function public.exam_session_ok(uuid) from public, anon;
grant execute on function public.exam_session_ok(uuid) to authenticated;

-- Shared check used by the policies below: SEB not required, or the exam
-- window is over (problem no longer secret), or a live session is presented.
create or replace function public.seb_gate_ok(p_assignment uuid, p_seb_config uuid, p_ends_at timestamptz) returns boolean
language sql stable security definer set search_path = public as $$
  select p_seb_config is null
      or now() > p_ends_at + interval '2 minutes'
      or public.exam_session_ok(p_assignment)
$$;
revoke all on function public.seb_gate_ok(uuid, uuid, timestamptz) from public, anon;
grant execute on function public.seb_gate_ok(uuid, uuid, timestamptz) to authenticated;

-- Repeats of the same blocked attempt by the same student are logged at most
-- once a minute, so a script hammering the gate can't flood the log.
drop function if exists public.log_exam_event(uuid, uuid, uuid, text, jsonb);
create function public.log_exam_event(
  p_assignment uuid, p_student uuid, p_session uuid, p_kind text, p_detail jsonb
) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_kind like 'blocked\_%' and exists (
    select 1 from public.exam_events e
    where e.assignment_id = p_assignment and e.student_id = p_student and e.kind = p_kind
      and e.created_at > now() - interval '1 minute'
  ) then
    return;
  end if;
  insert into public.exam_events (assignment_id, student_id, session_id, kind, detail, ip, user_agent)
  values (p_assignment, p_student, p_session, p_kind, coalesce(p_detail, '{}'::jsonb),
          public.request_ip(), left(coalesce(public.request_header('user-agent'), ''), 400));
end $$;
revoke all on function public.log_exam_event(uuid, uuid, uuid, text, jsonb) from public, anon, authenticated;

-- ---------- student RPCs ----------------------------------------------------

-- Step 1: get a one-time nonce to put in the page URL.
create or replace function public.exam_challenge(p_assignment uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_nonce text;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if not exists (
    select 1 from public.assignments a
    where a.id = p_assignment
      and (a.is_public or lower(a.assignee_email) = public.current_email())
  ) then
    raise exception 'assignment not found';
  end if;
  delete from public.exam_challenges where expires_at < now() or student_id = v_uid and assignment_id = p_assignment;
  v_nonce := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.exam_challenges (nonce, assignment_id, student_id, expires_at)
  values (v_nonce, p_assignment, v_uid, now() + interval '2 minutes');
  return v_nonce;
end $$;
revoke all on function public.exam_challenge(uuid) from public, anon;
grant execute on function public.exam_challenge(uuid) to authenticated;

-- Step 2: prove this page is running in SEB with the exam's config.
-- p_url is the page URL SEB hashed (with ?exam_nonce=…, no #fragment).
-- Returns {ok:true, token} or {ok:false, reason}. Never raises after the
-- sign-in check, so refusals are always logged.
create or replace function public.start_exam_session(
  p_assignment uuid, p_url text, p_config_key_hash text, p_browser_exam_key_hash text
) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  a public.assignments%rowtype;
  cfg public.seb_configs%rowtype;
  v_nonce text;
  v_existing public.exam_sessions%rowtype;
  v_token text;
  v_session uuid;
  v_ua text := coalesce(public.request_header('user-agent'), '');
  v_detail jsonb;
begin
  if v_uid is null then raise exception 'not signed in'; end if;

  select * into a from public.assignments x
  where x.id = p_assignment
    and (x.is_public or lower(x.assignee_email) = public.current_email());
  if not found then
    return json_build_object('ok', false, 'reason', 'not_assigned');
  end if;
  if a.seb_config_id is null then
    return json_build_object('ok', true, 'required', false);
  end if;

  v_detail := jsonb_build_object('seb', (v_ua ~ 'SEB/'), 'has_config_key', coalesce(p_config_key_hash, '') <> '');

  if now() < a.starts_at then
    return json_build_object('ok', false, 'reason', 'not_open', 'starts_at', a.starts_at);
  end if;
  if now() > a.ends_at then
    return json_build_object('ok', false, 'reason', 'closed');
  end if;
  if exists (select 1 from public.submissions s where s.assignment_id = a.id and s.student_id = v_uid) then
    return json_build_object('ok', false, 'reason', 'already_submitted');
  end if;

  -- Nonce must be one we issued to this student for this assignment.
  v_nonce := substring(coalesce(p_url, '') from '[?&]exam_nonce=([0-9a-f]{64})');
  delete from public.exam_challenges c
  where c.nonce = v_nonce and c.student_id = v_uid and c.assignment_id = a.id and c.expires_at >= now()
  returning c.nonce into v_nonce;
  if v_nonce is null then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_bad_challenge', v_detail);
    return json_build_object('ok', false, 'reason', 'bad_challenge');
  end if;

  select * into cfg from public.seb_configs where id = a.seb_config_id;
  if coalesce(p_config_key_hash, '') = '' then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_no_seb', v_detail);
    return json_build_object('ok', false, 'reason', 'no_seb');
  end if;
  if not exists (
    select 1 from unnest(cfg.config_keys) k
    where public.sha256_hex(p_url || lower(k)) = lower(p_config_key_hash)
  ) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_config', v_detail);
    return json_build_object('ok', false, 'reason', 'wrong_config');
  end if;
  if cardinality(cfg.browser_exam_keys) > 0 and not exists (
    select 1 from unnest(cfg.browser_exam_keys) k
    where public.sha256_hex(p_url || lower(k)) = lower(coalesce(p_browser_exam_key_hash, ''))
  ) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_browser', v_detail);
    return json_build_object('ok', false, 'reason', 'wrong_browser');
  end if;

  -- One device at a time. A session seen in the last 90 s blocks a new one;
  -- an older one (crash, closed laptop) is replaced.
  select * into v_existing from public.exam_sessions s
  where s.assignment_id = a.id and s.student_id = v_uid and s.status = 'active'
  order by s.last_seen_at desc limit 1;
  if found then
    if v_existing.last_seen_at > now() - interval '90 seconds' then
      perform public.log_exam_event(a.id, v_uid, v_existing.id, 'blocked_second_device',
        v_detail || jsonb_build_object('active_ip', v_existing.ip));
      return json_build_object('ok', false, 'reason', 'active_elsewhere');
    end if;
    update public.exam_sessions
       set status = 'revoked', ended_at = now(), end_reason = 'replaced'
     where assignment_id = a.id and student_id = v_uid and status = 'active';
    perform public.log_exam_event(a.id, v_uid, v_existing.id, 'session_replaced',
      jsonb_build_object('old_ip', v_existing.ip));
  end if;

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.exam_sessions (assignment_id, student_id, token_hash, ip, user_agent)
  values (a.id, v_uid, public.sha256_hex(v_token), public.request_ip(), left(v_ua, 400))
  returning id into v_session;
  perform public.log_exam_event(a.id, v_uid, v_session, 'session_started', v_detail);
  return json_build_object('ok', true, 'required', true, 'token', v_token, 'session_id', v_session);
end $$;
revoke all on function public.start_exam_session(uuid, text, text, text) from public, anon;
grant execute on function public.start_exam_session(uuid, text, text, text) to authenticated;

-- Keeps the session alive; tells the page if it was ended elsewhere.
create or replace function public.exam_heartbeat(p_assignment uuid) returns json
language plpgsql security definer set search_path = public as $$
declare
  s public.exam_sessions%rowtype;
begin
  select * into s from public.exam_sessions x
  where x.assignment_id = p_assignment and x.student_id = auth.uid()
    and x.token_hash = public.sha256_hex(coalesce(public.request_header('x-exam-session'), ''));
  if not found then return json_build_object('ok', false, 'reason', 'none'); end if;
  if s.status <> 'active' then
    return json_build_object('ok', false, 'reason', coalesce(s.end_reason, s.status));
  end if;
  update public.exam_sessions set last_seen_at = now() where id = s.id;
  -- A change of network mid-exam is worth a look.
  if coalesce(s.ip, '') <> '' and public.request_ip() <> '' and public.request_ip() <> s.ip then
    update public.exam_sessions set ip = public.request_ip() where id = s.id;
    perform public.log_exam_event(p_assignment, s.student_id, s.id, 'ip_changed', jsonb_build_object('old_ip', s.ip));
  end if;
  return json_build_object('ok', true);
end $$;
revoke all on function public.exam_heartbeat(uuid) from public, anon;
grant execute on function public.exam_heartbeat(uuid) to authenticated;

-- A submission (manual, auto or auto-collected) ends the student's sessions.
create or replace function public.on_submission_end_sessions() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.exam_sessions
     set status = 'ended', ended_at = now(), end_reason = 'submitted'
   where assignment_id = new.assignment_id and student_id = new.student_id and status = 'active';
  return new;
end $$;
revoke all on function public.on_submission_end_sessions() from public, anon, authenticated;
drop trigger if exists submissions_end_sessions on public.submissions;
create trigger submissions_end_sessions after insert on public.submissions
  for each row execute function public.on_submission_end_sessions();

-- ---------- policies: require the gate for SEB assignments -----------------

drop policy if exists projects_assigned_read on public.projects;
create policy projects_assigned_read on public.projects for select using (
  exists (
    select 1 from public.assignments a
    where a.project_id = projects.id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
      and public.seb_gate_ok(a.id, a.seb_config_id, a.ends_at)
  )
);

drop policy if exists assets_assigned_read on public.project_assets;
create policy assets_assigned_read on public.project_assets for select using (
  exists (
    select 1 from public.assignments a
    where a.project_id = project_assets.project_id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
      and public.seb_gate_ok(a.id, a.seb_config_id, a.ends_at)
  )
);

drop policy if exists submissions_self_write on public.submissions;
create policy submissions_self_write on public.submissions for insert with check (
  student_id = auth.uid()
  and exists (
    select 1 from public.assignments a
    where a.id = submissions.assignment_id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
      and now() <= a.ends_at + interval '30 seconds'
      and (a.seb_config_id is null or public.exam_session_ok(a.id))
  )
);

drop policy if exists drafts_self_rw on public.submission_drafts;
create policy drafts_self_rw on public.submission_drafts
  for all
  using (student_id = auth.uid())
  with check (
    student_id = auth.uid()
    and exists (
      select 1 from public.assignments a
      where a.id = submission_drafts.assignment_id
        and (a.is_public or lower(a.assignee_email) = public.current_email())
        and now() <= a.ends_at + interval '30 seconds'
        and (a.seb_config_id is null or public.exam_session_ok(a.id))
    )
  );

notify pgrst, 'reload schema';

-- =====================================================================
-- Exam activity tracking (same as migration_exam_tracking.sql)
-- =====================================================================
-- Exam activity tracking (exam-integrity plan, step 5). Needs migration_seb_gate.sql.
--
-- 1. Browser-reported events (pastes, copies, focus loss, typing activity, …)
--    go into exam_events through log_client_events(), which only accepts them
--    for the student's own open assignment (and, for SEB exams, only with a
--    live exam session). Rate- and size-limited.
-- 2. Code history: every autosave is diffed against the last recorded state
--    and, at most every 20 s, the changed files are stored in
--    submission_draft_versions, plus a final version on submit. Lets an admin
--    replay how the answer was written.
-- 3. exam_integrity_summary: per student + assignment counters for the admin
--    (risk badges are computed from it in the app, src/lib/integrity.ts).
-- Idempotent; the same SQL is appended to schema.sql.

-- ---------- 1. client events ------------------------------------------------

alter table public.exam_events add column if not exists client_ts timestamptz;
create index if not exists exam_events_student_idx on public.exam_events (assignment_id, student_id, created_at);

create or replace function public.log_client_events(p_assignment uuid, p_events jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  a public.assignments%rowtype;
  v_session uuid;
  v_existing integer;
  v_ip text := public.request_ip();
  v_ua text := left(coalesce(public.request_header('user-agent'), ''), 400);
  e jsonb;
  n integer := 0;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if jsonb_typeof(p_events) <> 'array' then raise exception 'events must be an array'; end if;
  if jsonb_array_length(p_events) > 100 then raise exception 'too many events in one call'; end if;

  select * into a from public.assignments x
  where x.id = p_assignment
    and (x.is_public or lower(x.assignee_email) = public.current_email())
    and now() >= x.starts_at and now() <= x.ends_at + interval '2 minutes';
  if not found then return 0; end if;

  if a.seb_config_id is not null then
    if not public.exam_session_ok(a.id) then return 0; end if;
    select s.id into v_session from public.exam_sessions s
    where s.assignment_id = a.id and s.student_id = v_uid and s.status = 'active'
      and s.token_hash = public.sha256_hex(coalesce(public.request_header('x-exam-session'), ''));
  end if;

  -- Hard cap per student per assignment, so a script can't fill the table.
  select count(*) into v_existing from public.exam_events
  where assignment_id = a.id and student_id = v_uid and client_ts is not null;
  if v_existing >= 3000 then return 0; end if;

  for e in select * from jsonb_array_elements(p_events) loop
    exit when v_existing + n >= 3000;
    continue when coalesce(e->>'kind', '') not in
      ('paste', 'large_insert', 'copy', 'focus_lost', 'activity', 'multi_screen', 'print_screen', 'tracker_started');
    e := jsonb_set(e, '{detail}', coalesce(e->'detail', '{}'::jsonb));
    continue when jsonb_typeof(e->'detail') <> 'object';
    continue when length((e->'detail')::text) > 6000;
    -- Numeric / boolean fields the summary view casts must be well-formed.
    continue when exists (
      select 1 from jsonb_each(e->'detail') d
      where (d.key in ('chars', 'away_ms', 'keys', 'lines', 'screens')
             and case when jsonb_typeof(d.value) = 'number'
                      then (d.value)::numeric < 0 or (d.value)::numeric > 100000000
                           or (d.value)::numeric <> trunc((d.value)::numeric)
                      else true end)
         or (d.key = 'internal' and jsonb_typeof(d.value) <> 'boolean')
    );
    continue when coalesce(e->>'at', '') <> '' and (e->>'at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$';
    insert into public.exam_events (assignment_id, student_id, session_id, kind, detail, ip, user_agent, client_ts)
    values (a.id, v_uid, v_session, e->>'kind', e->'detail', v_ip, v_ua,
            coalesce(nullif(e->>'at', '')::timestamptz, now()));
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.log_client_events(uuid, jsonb) from public, anon;
grant execute on function public.log_client_events(uuid, jsonb) to authenticated;

-- ---------- 2. code history -------------------------------------------------

create table if not exists public.submission_draft_versions (
  id bigint generated always as identity primary key,
  assignment_id uuid not null references public.assignments(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  saved_at timestamptz not null default now(),
  changed jsonb not null default '{}'::jsonb,   -- files whose content changed (full new content)
  removed text[] not null default '{}',          -- files deleted since the previous version
  is_final boolean not null default false        -- the submitted version
);
create index if not exists draft_versions_lookup_idx on public.submission_draft_versions (assignment_id, student_id, saved_at);

-- Last recorded state per student + assignment (the base for the next diff).
create table if not exists public.draft_version_heads (
  assignment_id uuid not null references public.assignments(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  files jsonb not null default '{}'::jsonb,
  recorded_at timestamptz not null,
  primary key (assignment_id, student_id)
);

alter table public.submission_draft_versions enable row level security;
alter table public.draft_version_heads enable row level security;
drop policy if exists draft_versions_admin_read on public.submission_draft_versions;
create policy draft_versions_admin_read on public.submission_draft_versions for select using (public.is_admin());
-- draft_version_heads: no policies (only the trigger functions use it).

create or replace function public.record_draft_version(
  p_assignment uuid, p_student uuid, p_files jsonb, p_final boolean
) returns void
language plpgsql security definer set search_path = public as $$
declare
  h public.draft_version_heads%rowtype;
  v_has_head boolean;
  v_changed jsonb;
  v_removed text[];
begin
  p_files := coalesce(p_files, '{}'::jsonb);
  select * into h from public.draft_version_heads
  where assignment_id = p_assignment and student_id = p_student for update;
  v_has_head := found;

  if v_has_head and not p_final and h.recorded_at > now() - interval '60 seconds' then
    return; -- throttle: the next save after 60 s will carry these changes too
  end if;

  select coalesce(jsonb_object_agg(k, v), '{}'::jsonb) into v_changed
  from jsonb_each(p_files) as f(k, v)
  where not v_has_head or h.files -> k is distinct from v;
  select coalesce(array_agg(k), '{}') into v_removed
  from jsonb_object_keys(coalesce(h.files, '{}'::jsonb)) as k
  where not (p_files ? k);

  if v_changed = '{}'::jsonb and cardinality(v_removed) = 0 and not p_final then
    return;
  end if;

  insert into public.submission_draft_versions (assignment_id, student_id, changed, removed, is_final)
  values (p_assignment, p_student, v_changed, v_removed, p_final);
  insert into public.draft_version_heads (assignment_id, student_id, files, recorded_at)
  values (p_assignment, p_student, p_files, now())
  on conflict (assignment_id, student_id) do update set files = excluded.files, recorded_at = excluded.recorded_at;
end $$;
revoke all on function public.record_draft_version(uuid, uuid, jsonb, boolean) from public, anon, authenticated;

create or replace function public.on_draft_save_version() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.record_draft_version(new.assignment_id, new.student_id, new.files, false);
  return new;
end $$;
revoke all on function public.on_draft_save_version() from public, anon, authenticated;
drop trigger if exists submission_drafts_version on public.submission_drafts;
create trigger submission_drafts_version after insert or update of files on public.submission_drafts
  for each row execute function public.on_draft_save_version();

create or replace function public.on_submission_final_version() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.record_draft_version(new.assignment_id, new.student_id, new.files, true);
  return new;
end $$;
revoke all on function public.on_submission_final_version() from public, anon, authenticated;
drop trigger if exists submissions_final_version on public.submissions;
create trigger submissions_final_version after insert on public.submissions
  for each row execute function public.on_submission_final_version();

-- ---------- 3. summary for admins -------------------------------------------

drop view if exists public.exam_integrity_summary;
create view public.exam_integrity_summary with (security_invoker = true) as
select
  e.assignment_id,
  e.student_id,
  count(*) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)) as pastes,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)), 0) as largest_paste,
  coalesce(sum((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)), 0) as pasted_chars,
  count(*) filter (where e.kind = 'large_insert') as large_inserts,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'large_insert'), 0) as largest_insert,
  count(*) filter (where e.kind = 'focus_lost') as focus_losses,
  (coalesce(sum((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000)::bigint as away_seconds,
  coalesce(max((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000 as longest_away_seconds,
  count(*) filter (where e.kind = 'copy') as copies,
  count(*) filter (where e.kind = 'print_screen') as print_screens,
  bool_or(e.kind = 'multi_screen') as multi_screen,
  coalesce(sum((e.detail->>'keys')::int) filter (where e.kind = 'activity'), 0) as keystrokes,
  count(*) filter (where e.kind = 'activity') as active_minutes,
  count(*) filter (where e.kind = 'blocked_no_seb') as blocked_no_seb,
  count(*) filter (where e.kind in ('blocked_wrong_config', 'blocked_wrong_browser')) as blocked_wrong_config,
  count(*) filter (where e.kind = 'blocked_second_device') as blocked_second_device,
  count(*) filter (where e.kind = 'session_replaced') as device_changes,
  count(*) filter (where e.kind = 'ip_changed') as ip_changes,
  bool_or(e.kind = 'tracker_started') as tracked
from public.exam_events e
where e.assignment_id is not null and e.student_id is not null
group by e.assignment_id, e.student_id;
grant select on public.exam_integrity_summary to authenticated;

notify pgrst, 'reload schema';

-- =====================================================================
-- Safe Exam Browser allowed networks (same as migration_seb_networks.sql)
-- =====================================================================
-- Allowed networks for Safe Exam Browser configs. Needs migration_seb_gate.sql
-- and migration_exam_tracking.sql.
--
-- Students take exams on their own laptops in the exam room. A config can
-- list the public IP range(s) of the exam-room Wi-Fi; then
-- start_exam_session refuses (reason `wrong_network`, logged as
-- `blocked_wrong_network`) a start from any other network, e.g. from home or
-- over a phone hotspot. If the IP changes mid-exam to one outside the ranges,
-- exam_heartbeat logs `left_allowed_network` but does NOT end the session
-- (Wi-Fi blips, roaming between access points).
--
-- Empty allowed_ip_ranges (the default) = no restriction, behaviour unchanged.
--
-- Which header holds the client IP on hosted Supabase:
--   PostgREST exposes the HTTP headers as request.headers. Hosted Supabase
--   sits behind Cloudflare and its API gateway. `x-forwarded-for` is NOT safe
--   for this: a client-sent X-Forwarded-For is kept and the gateway appends
--   the real address, so the FIRST entry is whatever the caller wrote
--   (observed: `x-forwarded-for: spoofed,68.65.164.215` with
--   `cf-connecting-ip: 68.65.164.215`, github.com/orgs/supabase/discussions/34647).
--   `cf-connecting-ip` is set by Cloudflare to the address that connected to
--   it and is what we trust. Fallback, if it is ever missing: the LAST
--   x-forwarded-for entry (the one the gateway added), never the first.
--   This was not verified against our own project with a live request; check
--   it in the dry run (README, "Allowed networks").
-- public.request_ip() (used for logging) is left as it is.
--
-- Idempotent; the same SQL is appended to schema.sql.

alter table public.seb_configs
  add column if not exists allowed_ip_ranges cidr[] not null default '{}';

-- NULL when the text is not an IP address.
create or replace function public.try_inet(p text) returns inet
language plpgsql immutable set search_path = public as $$
begin
  if p is null or btrim(p) = '' then return null; end if;
  return btrim(p)::inet;
exception when others then
  return null;
end $$;

-- The client address we trust for the network check (see header comment).
create or replace function public.request_client_inet() returns inet
language sql stable set search_path = public as $$
  select coalesce(
    public.try_inet(public.request_header('cf-connecting-ip')),
    public.try_inet((regexp_split_to_array(coalesce(public.request_header('x-forwarded-for'), ''), '\s*,\s*'))
                    [cardinality(regexp_split_to_array(coalesce(public.request_header('x-forwarded-for'), ''), '\s*,\s*'))])
  )
$$;

-- True when the config has no ranges, or the address is in one of them.
-- A missing / unparsable address is never on an allowed network.
create or replace function public.seb_network_ok(p_ranges cidr[], p_ip inet) returns boolean
language sql immutable set search_path = public as $$
  select coalesce(cardinality(p_ranges), 0) = 0
      or (p_ip is not null and p_ip <<= any(p_ranges))
$$;

-- ---------- start_exam_session: + network check -----------------------------
-- Same as migration_seb_gate.sql, plus the "Allowed networks" step after the
-- SEB checks (so a non-SEB attempt is still reported as no_seb).
create or replace function public.start_exam_session(
  p_assignment uuid, p_url text, p_config_key_hash text, p_browser_exam_key_hash text
) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  a public.assignments%rowtype;
  cfg public.seb_configs%rowtype;
  v_nonce text;
  v_existing public.exam_sessions%rowtype;
  v_token text;
  v_session uuid;
  v_ua text := coalesce(public.request_header('user-agent'), '');
  v_detail jsonb;
  v_ip inet := public.request_client_inet();
begin
  if v_uid is null then raise exception 'not signed in'; end if;

  select * into a from public.assignments x
  where x.id = p_assignment
    and (x.is_public or lower(x.assignee_email) = public.current_email());
  if not found then
    return json_build_object('ok', false, 'reason', 'not_assigned');
  end if;
  if a.seb_config_id is null then
    return json_build_object('ok', true, 'required', false);
  end if;

  v_detail := jsonb_build_object('seb', (v_ua ~ 'SEB/'), 'has_config_key', coalesce(p_config_key_hash, '') <> '');

  if now() < a.starts_at then
    return json_build_object('ok', false, 'reason', 'not_open', 'starts_at', a.starts_at);
  end if;
  if now() > a.ends_at then
    return json_build_object('ok', false, 'reason', 'closed');
  end if;
  if exists (select 1 from public.submissions s where s.assignment_id = a.id and s.student_id = v_uid) then
    return json_build_object('ok', false, 'reason', 'already_submitted');
  end if;

  -- Nonce must be one we issued to this student for this assignment.
  v_nonce := substring(coalesce(p_url, '') from '[?&]exam_nonce=([0-9a-f]{64})');
  delete from public.exam_challenges c
  where c.nonce = v_nonce and c.student_id = v_uid and c.assignment_id = a.id and c.expires_at >= now()
  returning c.nonce into v_nonce;
  if v_nonce is null then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_bad_challenge', v_detail);
    return json_build_object('ok', false, 'reason', 'bad_challenge');
  end if;

  select * into cfg from public.seb_configs where id = a.seb_config_id;
  if coalesce(p_config_key_hash, '') = '' then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_no_seb', v_detail);
    return json_build_object('ok', false, 'reason', 'no_seb');
  end if;
  if not exists (
    select 1 from unnest(cfg.config_keys) k
    where public.sha256_hex(p_url || lower(k)) = lower(p_config_key_hash)
  ) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_config', v_detail);
    return json_build_object('ok', false, 'reason', 'wrong_config');
  end if;
  if cardinality(cfg.browser_exam_keys) > 0 and not exists (
    select 1 from unnest(cfg.browser_exam_keys) k
    where public.sha256_hex(p_url || lower(k)) = lower(coalesce(p_browser_exam_key_hash, ''))
  ) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_browser', v_detail);
    return json_build_object('ok', false, 'reason', 'wrong_browser');
  end if;

  -- Allowed networks (exam-room Wi-Fi). No / unparsable address = refused.
  if not public.seb_network_ok(cfg.allowed_ip_ranges, v_ip) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_network',
      v_detail || jsonb_build_object('client_ip', coalesce(host(v_ip), ''), 'ip_found', v_ip is not null));
    return json_build_object('ok', false, 'reason', 'wrong_network');
  end if;

  -- One device at a time. A session seen in the last 90 s blocks a new one;
  -- an older one (crash, closed laptop) is replaced.
  select * into v_existing from public.exam_sessions s
  where s.assignment_id = a.id and s.student_id = v_uid and s.status = 'active'
  order by s.last_seen_at desc limit 1;
  if found then
    if v_existing.last_seen_at > now() - interval '90 seconds' then
      perform public.log_exam_event(a.id, v_uid, v_existing.id, 'blocked_second_device',
        v_detail || jsonb_build_object('active_ip', v_existing.ip));
      return json_build_object('ok', false, 'reason', 'active_elsewhere');
    end if;
    update public.exam_sessions
       set status = 'revoked', ended_at = now(), end_reason = 'replaced'
     where assignment_id = a.id and student_id = v_uid and status = 'active';
    perform public.log_exam_event(a.id, v_uid, v_existing.id, 'session_replaced',
      jsonb_build_object('old_ip', v_existing.ip));
  end if;

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.exam_sessions (assignment_id, student_id, token_hash, ip, user_agent)
  values (a.id, v_uid, public.sha256_hex(v_token), public.request_ip(), left(v_ua, 400))
  returning id into v_session;
  perform public.log_exam_event(a.id, v_uid, v_session, 'session_started', v_detail);
  return json_build_object('ok', true, 'required', true, 'token', v_token, 'session_id', v_session);
end $$;
revoke all on function public.start_exam_session(uuid, text, text, text) from public, anon;
grant execute on function public.start_exam_session(uuid, text, text, text) to authenticated;

-- ---------- exam_heartbeat: + left_allowed_network ---------------------------
-- Same as migration_seb_gate.sql. When the IP changes, ip_changed is logged as
-- before and, if the config has allowed ranges and the new address is outside
-- them (or can't be read), left_allowed_network too. The session continues.
create or replace function public.exam_heartbeat(p_assignment uuid) returns json
language plpgsql security definer set search_path = public as $$
declare
  s public.exam_sessions%rowtype;
  v_ip text := public.request_ip();
  v_ranges cidr[];
  v_client inet;
begin
  select * into s from public.exam_sessions x
  where x.assignment_id = p_assignment and x.student_id = auth.uid()
    and x.token_hash = public.sha256_hex(coalesce(public.request_header('x-exam-session'), ''));
  if not found then return json_build_object('ok', false, 'reason', 'none'); end if;
  if s.status <> 'active' then
    return json_build_object('ok', false, 'reason', coalesce(s.end_reason, s.status));
  end if;
  update public.exam_sessions set last_seen_at = now() where id = s.id;
  -- A change of network mid-exam is worth a look.
  if coalesce(s.ip, '') <> '' and v_ip <> '' and v_ip <> s.ip then
    update public.exam_sessions set ip = v_ip where id = s.id;
    perform public.log_exam_event(p_assignment, s.student_id, s.id, 'ip_changed', jsonb_build_object('old_ip', s.ip));
    select c.allowed_ip_ranges into v_ranges
    from public.assignments a join public.seb_configs c on c.id = a.seb_config_id
    where a.id = p_assignment;
    v_client := public.request_client_inet();
    if not public.seb_network_ok(v_ranges, v_client) then
      perform public.log_exam_event(p_assignment, s.student_id, s.id, 'left_allowed_network',
        jsonb_build_object('old_ip', s.ip, 'client_ip', coalesce(host(v_client), '')));
    end if;
  end if;
  return json_build_object('ok', true);
end $$;
revoke all on function public.exam_heartbeat(uuid) from public, anon;
grant execute on function public.exam_heartbeat(uuid) to authenticated;

-- ---------- summary for admins: + network counters --------------------------
-- Same as migration_exam_tracking.sql plus blocked_wrong_network and
-- left_allowed_network (new columns at the end).
drop view if exists public.exam_integrity_summary;
create view public.exam_integrity_summary with (security_invoker = true) as
select
  e.assignment_id,
  e.student_id,
  count(*) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)) as pastes,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)), 0) as largest_paste,
  coalesce(sum((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)), 0) as pasted_chars,
  count(*) filter (where e.kind = 'large_insert') as large_inserts,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'large_insert'), 0) as largest_insert,
  count(*) filter (where e.kind = 'focus_lost') as focus_losses,
  (coalesce(sum((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000)::bigint as away_seconds,
  coalesce(max((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000 as longest_away_seconds,
  count(*) filter (where e.kind = 'copy') as copies,
  count(*) filter (where e.kind = 'print_screen') as print_screens,
  bool_or(e.kind = 'multi_screen') as multi_screen,
  coalesce(sum((e.detail->>'keys')::int) filter (where e.kind = 'activity'), 0) as keystrokes,
  count(*) filter (where e.kind = 'activity') as active_minutes,
  count(*) filter (where e.kind = 'blocked_no_seb') as blocked_no_seb,
  count(*) filter (where e.kind in ('blocked_wrong_config', 'blocked_wrong_browser')) as blocked_wrong_config,
  count(*) filter (where e.kind = 'blocked_second_device') as blocked_second_device,
  count(*) filter (where e.kind = 'session_replaced') as device_changes,
  count(*) filter (where e.kind = 'ip_changed') as ip_changes,
  bool_or(e.kind = 'tracker_started') as tracked,
  count(*) filter (where e.kind = 'blocked_wrong_network') as blocked_wrong_network,
  count(*) filter (where e.kind = 'left_allowed_network') as left_allowed_network
from public.exam_events e
where e.assignment_id is not null and e.student_id is not null
group by e.assignment_id, e.student_id;
grant select on public.exam_integrity_summary to authenticated;

notify pgrst, 'reload schema';

-- =====================================================================
-- Re-entry approval (same as migration_seb_reentry.sql)
-- =====================================================================
-- Re-entry needs invigilator approval. Needs migration_seb_gate.sql,
-- migration_exam_tracking.sql and migration_seb_networks.sql (run after them).
--
-- Before: a student who left a locked exam (quit SEB, laptop died) could get
-- back in on their own after 90 s. Now any new session for an exam the student
-- already had a session for needs an invigilator's approval:
--   * start_exam_session returns `needs_approval` and opens a pending request
--     (logged `reentry_requested`; `blocked_second_device` too if the earlier
--     session is still alive);
--   * the student's page waits (exam_reentry_status) and continues by itself;
--   * an invigilator approves or denies on Admin → Exam security
--     (decide_exam_reentry, logged with who decided). Approving ends the
--     earlier session, and the next attempt uses the approval once.
-- A reload inside the same SEB window is not a re-entry: it resumes with the
-- token it already holds. Idempotent; the same SQL is appended to schema.sql.

create table if not exists public.exam_reentry_requests (
  id uuid primary key default gen_random_uuid(),
  assignment_id uuid not null references public.assignments(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'used')),
  requested_at timestamptz not null default now(),
  last_attempt_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid references public.profiles(id) on delete set null,
  used_at timestamptz,
  ip text,
  user_agent text,
  other_device_active boolean not null default false
);
-- At most one open (pending or approved) request per student per exam.
create unique index if not exists exam_reentry_open_uniq
  on public.exam_reentry_requests (assignment_id, student_id) where status in ('pending', 'approved');
create index if not exists exam_reentry_pending_idx on public.exam_reentry_requests (status, requested_at desc);

alter table public.exam_reentry_requests enable row level security;
drop policy if exists exam_reentry_admin_read on public.exam_reentry_requests;
create policy exam_reentry_admin_read on public.exam_reentry_requests for select using (public.is_admin());
-- Writes only through the functions below.

-- ---------- start_exam_session: + re-entry approval ------------------------
-- Same as migration_seb_networks.sql except the one-device block.
create or replace function public.start_exam_session(
  p_assignment uuid, p_url text, p_config_key_hash text, p_browser_exam_key_hash text
) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  a public.assignments%rowtype;
  cfg public.seb_configs%rowtype;
  v_nonce text;
  v_existing public.exam_sessions%rowtype;
  v_token text;
  v_session uuid;
  v_ua text := coalesce(public.request_header('user-agent'), '');
  v_detail jsonb;
  v_ip inet := public.request_client_inet();
  v_req public.exam_reentry_requests%rowtype;
  v_live boolean;
  v_reentry boolean := false;
begin
  if v_uid is null then raise exception 'not signed in'; end if;

  select * into a from public.assignments x
  where x.id = p_assignment
    and (x.is_public or lower(x.assignee_email) = public.current_email());
  if not found then
    return json_build_object('ok', false, 'reason', 'not_assigned');
  end if;
  if a.seb_config_id is null then
    return json_build_object('ok', true, 'required', false);
  end if;

  v_detail := jsonb_build_object('seb', (v_ua ~ 'SEB/'), 'has_config_key', coalesce(p_config_key_hash, '') <> '');

  if now() < a.starts_at then
    return json_build_object('ok', false, 'reason', 'not_open', 'starts_at', a.starts_at);
  end if;
  if now() > a.ends_at then
    return json_build_object('ok', false, 'reason', 'closed');
  end if;
  if exists (select 1 from public.submissions s where s.assignment_id = a.id and s.student_id = v_uid) then
    return json_build_object('ok', false, 'reason', 'already_submitted');
  end if;

  -- Nonce must be one we issued to this student for this assignment.
  v_nonce := substring(coalesce(p_url, '') from '[?&]exam_nonce=([0-9a-f]{64})');
  delete from public.exam_challenges c
  where c.nonce = v_nonce and c.student_id = v_uid and c.assignment_id = a.id and c.expires_at >= now()
  returning c.nonce into v_nonce;
  if v_nonce is null then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_bad_challenge', v_detail);
    return json_build_object('ok', false, 'reason', 'bad_challenge');
  end if;

  select * into cfg from public.seb_configs where id = a.seb_config_id;
  if coalesce(p_config_key_hash, '') = '' then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_no_seb', v_detail);
    return json_build_object('ok', false, 'reason', 'no_seb');
  end if;
  if not exists (
    select 1 from unnest(cfg.config_keys) k
    where public.sha256_hex(p_url || lower(k)) = lower(p_config_key_hash)
  ) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_config', v_detail);
    return json_build_object('ok', false, 'reason', 'wrong_config');
  end if;
  if cardinality(cfg.browser_exam_keys) > 0 and not exists (
    select 1 from unnest(cfg.browser_exam_keys) k
    where public.sha256_hex(p_url || lower(k)) = lower(coalesce(p_browser_exam_key_hash, ''))
  ) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_browser', v_detail);
    return json_build_object('ok', false, 'reason', 'wrong_browser');
  end if;

  -- Allowed networks (exam-room Wi-Fi). No / unparsable address = refused.
  if not public.seb_network_ok(cfg.allowed_ip_ranges, v_ip) then
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_wrong_network',
      v_detail || jsonb_build_object('client_ip', coalesce(host(v_ip), ''), 'ip_found', v_ip is not null));
    return json_build_object('ok', false, 'reason', 'wrong_network');
  end if;

  -- Re-entry needs an invigilator. A student who already had a session for
  -- this exam (left SEB, laptop died, opened it elsewhere) gets a pending
  -- request instead of a session; an invigilator approves it on Admin → Exam
  -- security, and the next attempt uses that approval once. A reload in the
  -- same SEB window never gets here: it resumes with its stored token.
  if exists (select 1 from public.exam_sessions s where s.assignment_id = a.id and s.student_id = v_uid) then
    select * into v_req from public.exam_reentry_requests r
    where r.assignment_id = a.id and r.student_id = v_uid and r.status = 'approved'
    order by r.decided_at desc limit 1 for update;
    if found then
      update public.exam_reentry_requests set status = 'used', used_at = now() where id = v_req.id;
      update public.exam_sessions
         set status = 'revoked', ended_at = now(), end_reason = 'reentry_approved'
       where assignment_id = a.id and student_id = v_uid and status = 'active';
      v_reentry := true;
    else
      v_live := exists (
        select 1 from public.exam_sessions s
        where s.assignment_id = a.id and s.student_id = v_uid and s.status = 'active'
          and s.last_seen_at > now() - interval '90 seconds');
      if v_live then
        perform public.log_exam_event(a.id, v_uid, null, 'blocked_second_device', v_detail);
      end if;
      select * into v_req from public.exam_reentry_requests r
      where r.assignment_id = a.id and r.student_id = v_uid and r.status = 'pending' for update;
      if found then
        update public.exam_reentry_requests
           set last_attempt_at = now(), ip = public.request_ip(), user_agent = left(v_ua, 400),
               other_device_active = v_live
         where id = v_req.id;
      else
        insert into public.exam_reentry_requests (assignment_id, student_id, ip, user_agent, other_device_active)
        values (a.id, v_uid, public.request_ip(), left(v_ua, 400), v_live);
        perform public.log_exam_event(a.id, v_uid, null, 'reentry_requested',
          v_detail || jsonb_build_object('other_device_active', v_live));
      end if;
      return json_build_object('ok', false, 'reason', 'needs_approval', 'other_device_active', v_live);
    end if;
  end if;

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.exam_sessions (assignment_id, student_id, token_hash, ip, user_agent)
  values (a.id, v_uid, public.sha256_hex(v_token), public.request_ip(), left(v_ua, 400))
  returning id into v_session;
  perform public.log_exam_event(a.id, v_uid, v_session, 'session_started', v_detail || jsonb_build_object('reentry', v_reentry));
  return json_build_object('ok', true, 'required', true, 'token', v_token, 'session_id', v_session);
end $$;
revoke all on function public.start_exam_session(uuid, text, text, text) from public, anon;
grant execute on function public.start_exam_session(uuid, text, text, text) to authenticated;

-- ---------- student: is my request approved yet? ---------------------------
create or replace function public.exam_reentry_status(p_assignment uuid) returns json
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select json_build_object('status', r.status, 'requested_at', r.requested_at)
       from public.exam_reentry_requests r
      where r.assignment_id = p_assignment and r.student_id = auth.uid()
      order by r.requested_at desc limit 1),
    json_build_object('status', 'none'))
$$;
revoke all on function public.exam_reentry_status(uuid) from public, anon;
grant execute on function public.exam_reentry_status(uuid) to authenticated;

-- ---------- invigilator: approve / deny ------------------------------------
create or replace function public.decide_exam_reentry(p_request uuid, p_approve boolean) returns json
language plpgsql security definer set search_path = public as $$
declare
  r public.exam_reentry_requests%rowtype;
  v_by text;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  select * into r from public.exam_reentry_requests where id = p_request for update;
  if not found then return json_build_object('ok', false, 'reason', 'not_found'); end if;
  if r.status <> 'pending' then return json_build_object('ok', false, 'reason', 'already_' || r.status); end if;
  update public.exam_reentry_requests
     set status = case when p_approve then 'approved' else 'denied' end,
         decided_at = now(), decided_by = auth.uid()
   where id = r.id;
  if p_approve then
    -- The earlier device stops at once (its page shows "session ended").
    update public.exam_sessions
       set status = 'revoked', ended_at = now(), end_reason = 'reentry_approved'
     where assignment_id = r.assignment_id and student_id = r.student_id and status = 'active';
  end if;
  select email into v_by from public.profiles where id = auth.uid();
  perform public.log_exam_event(r.assignment_id, r.student_id, null,
    case when p_approve then 'reentry_approved' else 'reentry_denied' end,
    jsonb_build_object('by', coalesce(v_by, ''), 'waited_s', extract(epoch from now() - r.requested_at)::int));
  return json_build_object('ok', true);
end $$;
revoke all on function public.decide_exam_reentry(uuid, boolean) from public, anon;
grant execute on function public.decide_exam_reentry(uuid, boolean) to authenticated;

-- ---------- summary for admins: + re-entry counters -------------------------
-- Same as migration_seb_networks.sql plus three columns at the end.
drop view if exists public.exam_integrity_summary;
create view public.exam_integrity_summary with (security_invoker = true) as
select
  e.assignment_id,
  e.student_id,
  count(*) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)) as pastes,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)), 0) as largest_paste,
  coalesce(sum((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false)), 0) as pasted_chars,
  count(*) filter (where e.kind = 'large_insert') as large_inserts,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'large_insert'), 0) as largest_insert,
  count(*) filter (where e.kind = 'focus_lost') as focus_losses,
  (coalesce(sum((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000)::bigint as away_seconds,
  coalesce(max((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000 as longest_away_seconds,
  count(*) filter (where e.kind = 'copy') as copies,
  count(*) filter (where e.kind = 'print_screen') as print_screens,
  bool_or(e.kind = 'multi_screen') as multi_screen,
  coalesce(sum((e.detail->>'keys')::int) filter (where e.kind = 'activity'), 0) as keystrokes,
  count(*) filter (where e.kind = 'activity') as active_minutes,
  count(*) filter (where e.kind = 'blocked_no_seb') as blocked_no_seb,
  count(*) filter (where e.kind in ('blocked_wrong_config', 'blocked_wrong_browser')) as blocked_wrong_config,
  count(*) filter (where e.kind = 'blocked_second_device') as blocked_second_device,
  count(*) filter (where e.kind = 'session_replaced') as device_changes,
  count(*) filter (where e.kind = 'ip_changed') as ip_changes,
  bool_or(e.kind = 'tracker_started') as tracked,
  count(*) filter (where e.kind = 'blocked_wrong_network') as blocked_wrong_network,
  count(*) filter (where e.kind = 'left_allowed_network') as left_allowed_network,
  count(*) filter (where e.kind = 'reentry_requested') as reentry_requests,
  count(*) filter (where e.kind = 'reentry_approved') as reentries,
  count(*) filter (where e.kind = 'reentry_denied') as reentries_denied
from public.exam_events e
where e.assignment_id is not null and e.student_id is not null
group by e.assignment_id, e.student_id;
grant select on public.exam_integrity_summary to authenticated;

notify pgrst, 'reload schema';

-- =====================================================================
-- Invigilator admission + attendance (same as migration_exam_admission.sql)
-- =====================================================================
-- Invigilator admission + manual attendance. Needs migration_seb_gate.sql,
-- migration_exam_tracking.sql and migration_seb_reentry.sql (run after them).
--
-- Stops students taking an exam from outside the exam room. An assignment
-- with require_admission = true (Admin → Assignments, "Invigilator must allow
-- entry") stays hidden until an invigilator marks the student Present on the
-- attendance sheet (Admin → Exam security). Works with or without Safe Exam
-- Browser:
--   * the student's page calls request_exam_admission: they appear as
--     "Waiting" on the sheet and their page continues by itself once allowed;
--   * set_exam_attendance (admins only) marks Present (= allowed in) or
--     Absent (= kept out; an open exam session is ended), logged with who did it;
--   * the database hides the problem/assets and refuses drafts and
--     submissions until the student is Present (same policies as the SEB gate,
--     plus one condition). After the exam window the problem is readable as
--     before.
-- Assignments with require_admission = false (the default) are unchanged.
-- Idempotent; the same SQL is appended to schema.sql.

alter table public.assignments
  add column if not exists require_admission boolean not null default false;

-- One row per student per assignment, keyed by email so a public assignment
-- (one row for everyone) works too. No row = not marked yet.
create table if not exists public.exam_attendance (
  assignment_id uuid not null references public.assignments(id) on delete cascade,
  email text not null,                          -- lowercased
  status text not null check (status in ('waiting', 'present', 'absent')),
  requested_at timestamptz,                     -- first time the student opened the exam
  last_attempt_at timestamptz,
  ip text,
  marked_at timestamptz,
  marked_by uuid references public.profiles(id) on delete set null,
  primary key (assignment_id, email)
);
create index if not exists exam_attendance_status_idx on public.exam_attendance (status, requested_at);

alter table public.exam_attendance enable row level security;
drop policy if exists exam_attendance_admin_read on public.exam_attendance;
create policy exam_attendance_admin_read on public.exam_attendance for select using (public.is_admin());
-- Writes only through the functions below.

-- ---------- helpers ---------------------------------------------------------

-- True when the signed-in student is marked Present for this assignment.
create or replace function public.exam_admitted(p_assignment uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.exam_attendance t
    where t.assignment_id = p_assignment
      and t.email = public.current_email()
      and t.status = 'present'
  )
$$;
revoke all on function public.exam_admitted(uuid) from public, anon;
grant execute on function public.exam_admitted(uuid) to authenticated;

-- Read check: admission not required, the window is over, or Present.
create or replace function public.exam_admission_ok(p_assignment uuid, p_required boolean, p_ends_at timestamptz) returns boolean
language sql stable security definer set search_path = public as $$
  select not coalesce(p_required, false)
      or now() > p_ends_at + interval '2 minutes'
      or public.exam_admitted(p_assignment)
$$;
revoke all on function public.exam_admission_ok(uuid, boolean, timestamptz) from public, anon;
grant execute on function public.exam_admission_ok(uuid, boolean, timestamptz) to authenticated;

-- ---------- student: ask to be let in / am I allowed yet? -------------------
-- Returns {status}: not_required | present | absent | waiting | not_open |
-- closed | not_assigned. Safe to call repeatedly (the waiting page polls it).
create or replace function public.request_exam_admission(p_assignment uuid) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_email text := public.current_email();
  a public.assignments%rowtype;
  t public.exam_attendance%rowtype;
begin
  if v_uid is null then raise exception 'not signed in'; end if;

  select * into a from public.assignments x
  where x.id = p_assignment
    and (x.is_public or lower(x.assignee_email) = v_email);
  if not found then return json_build_object('status', 'not_assigned'); end if;
  if not a.require_admission then return json_build_object('status', 'not_required'); end if;

  select * into t from public.exam_attendance
  where assignment_id = a.id and email = v_email for update;
  if found and t.status = 'present' then
    return json_build_object('status', 'present');
  end if;
  if now() < a.starts_at then return json_build_object('status', 'not_open', 'starts_at', a.starts_at); end if;
  if now() > a.ends_at then return json_build_object('status', 'closed'); end if;

  if found and t.status = 'absent' then
    update public.exam_attendance set last_attempt_at = now(), ip = public.request_ip()
     where assignment_id = a.id and email = v_email;
    perform public.log_exam_event(a.id, v_uid, null, 'blocked_marked_absent', '{}'::jsonb);
    return json_build_object('status', 'absent');
  end if;

  if found then
    update public.exam_attendance set last_attempt_at = now(), ip = public.request_ip()
     where assignment_id = a.id and email = v_email;
  else
    insert into public.exam_attendance (assignment_id, email, status, requested_at, last_attempt_at, ip)
    values (a.id, v_email, 'waiting', now(), now(), public.request_ip())
    on conflict (assignment_id, email) do nothing;
    perform public.log_exam_event(a.id, v_uid, null, 'admission_requested', '{}'::jsonb);
  end if;
  return json_build_object('status', 'waiting');
end $$;
revoke all on function public.request_exam_admission(uuid) from public, anon;
grant execute on function public.request_exam_admission(uuid) to authenticated;

-- ---------- invigilator: mark Present (allow) / Absent / clear -------------
-- p_status: 'present' | 'absent' | null (clear the mark). Absent also ends an
-- open exam session, so a student let in by mistake is stopped at once.
create or replace function public.set_exam_attendance(p_assignment uuid, p_email text, p_status text) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  a public.assignments%rowtype;
  v_student uuid;
  v_by text;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  if p_status is not null and p_status not in ('present', 'absent') then
    return json_build_object('ok', false, 'reason', 'bad_status');
  end if;
  select * into a from public.assignments x
  where x.id = p_assignment and (x.is_public or lower(x.assignee_email) = v_email);
  if not found or v_email = '' then return json_build_object('ok', false, 'reason', 'not_assigned'); end if;

  if p_status is null then
    delete from public.exam_attendance where assignment_id = a.id and email = v_email;
  else
    insert into public.exam_attendance (assignment_id, email, status, marked_at, marked_by)
    values (a.id, v_email, p_status, now(), auth.uid())
    on conflict (assignment_id, email) do update
      set status = excluded.status, marked_at = now(), marked_by = auth.uid();
  end if;

  select id into v_student from public.profiles where lower(email) = v_email;
  if p_status = 'absent' and v_student is not null then
    update public.exam_sessions
       set status = 'revoked', ended_at = now(), end_reason = 'marked_absent'
     where assignment_id = a.id and student_id = v_student and status = 'active';
  end if;

  select email into v_by from public.profiles where id = auth.uid();
  if v_student is not null then
    perform public.log_exam_event(a.id, v_student, null,
      case p_status when 'present' then 'admitted' when 'absent' then 'marked_absent' else 'attendance_cleared' end,
      jsonb_build_object('by', coalesce(v_by, '')));
  end if;
  return json_build_object('ok', true);
end $$;
revoke all on function public.set_exam_attendance(uuid, text, text) from public, anon;
grant execute on function public.set_exam_attendance(uuid, text, text) to authenticated;

-- ---------- policies: + admission ------------------------------------------
-- Same as migration_seb_gate.sql plus one admission condition each.

drop policy if exists projects_assigned_read on public.projects;
create policy projects_assigned_read on public.projects for select using (
  exists (
    select 1 from public.assignments a
    where a.project_id = projects.id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
      and public.seb_gate_ok(a.id, a.seb_config_id, a.ends_at)
      and public.exam_admission_ok(a.id, a.require_admission, a.ends_at)
  )
);

drop policy if exists assets_assigned_read on public.project_assets;
create policy assets_assigned_read on public.project_assets for select using (
  exists (
    select 1 from public.assignments a
    where a.project_id = project_assets.project_id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
      and public.seb_gate_ok(a.id, a.seb_config_id, a.ends_at)
      and public.exam_admission_ok(a.id, a.require_admission, a.ends_at)
  )
);

drop policy if exists submissions_self_write on public.submissions;
create policy submissions_self_write on public.submissions for insert with check (
  student_id = auth.uid()
  and exists (
    select 1 from public.assignments a
    where a.id = submissions.assignment_id
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at
      and now() <= a.ends_at + interval '30 seconds'
      and (a.seb_config_id is null or public.exam_session_ok(a.id))
      and (not a.require_admission or public.exam_admitted(a.id))
  )
);

drop policy if exists drafts_self_rw on public.submission_drafts;
create policy drafts_self_rw on public.submission_drafts
  for all
  using (student_id = auth.uid())
  with check (
    student_id = auth.uid()
    and exists (
      select 1 from public.assignments a
      where a.id = submission_drafts.assignment_id
        and (a.is_public or lower(a.assignee_email) = public.current_email())
        and now() <= a.ends_at + interval '30 seconds'
        and (a.seb_config_id is null or public.exam_session_ok(a.id))
        and (not a.require_admission or public.exam_admitted(a.id))
    )
  );

notify pgrst, 'reload schema';

-- =====================================================================
-- Faster RLS: wrap per-user helpers (same as migration_rls_initplan.sql)
-- Keep this LAST: it rewrites the policies created above.
-- =====================================================================
-- Faster row-level security: evaluate the signed-in user's helpers once per
-- query instead of once per row.
--
-- `is_admin()`, `current_email()` and `auth.uid()` depend only on who is
-- signed in, never on the row, so `(select is_admin())` returns exactly the
-- same value. Postgres then computes it once per query (an InitPlan) instead
-- of re-running it for every row it checks. Who can see or change what is
-- unchanged. Supabase recommends this pattern ("RLS performance" guide).
--
-- Measured before this change: an admin listing 1000 submissions with their
-- projects took ~3.7 s in the database (the API cancels at 8 s).
--
-- Only these three helpers are wrapped. Helpers that take the row's values,
-- such as seb_gate_ok(a.id, ...), exam_admission_ok(a.id, ...),
-- exam_admitted(a.id) and exam_session_ok(a.id), must run per row and are
-- left alone.
--
-- Rewrites every policy in schema public in place (ALTER POLICY keeps its
-- name, command and roles). Idempotent: already-wrapped calls are skipped,
-- so re-running changes nothing. Run it after any migration that recreates
-- policies (it is also the last block of schema.sql).

do $$
declare
  p record;
  v_using text;
  v_check text;
  v_sql text;
begin
  for p in
    select schemaname, tablename, policyname, qual, with_check
    from pg_policies
    where schemaname = 'public'
  loop
    v_using := p.qual;
    v_check := p.with_check;
    -- (?<!SELECT ) skips calls that are already wrapped: Postgres prints a
    -- wrapped call as "( SELECT is_admin() AS is_admin)".
    v_using := regexp_replace(v_using, '(?<!SELECT )(?<![\w.])is_admin\(\)', '(select public.is_admin())', 'g');
    v_using := regexp_replace(v_using, '(?<!SELECT )(?<![\w.])current_email\(\)', '(select public.current_email())', 'g');
    v_using := regexp_replace(v_using, '(?<!SELECT )auth\.uid\(\)', '(select auth.uid())', 'g');
    v_check := regexp_replace(v_check, '(?<!SELECT )(?<![\w.])is_admin\(\)', '(select public.is_admin())', 'g');
    v_check := regexp_replace(v_check, '(?<!SELECT )(?<![\w.])current_email\(\)', '(select public.current_email())', 'g');
    v_check := regexp_replace(v_check, '(?<!SELECT )auth\.uid\(\)', '(select auth.uid())', 'g');

    if v_using is distinct from p.qual or v_check is distinct from p.with_check then
      v_sql := format('alter policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
      if v_using is not null then v_sql := v_sql || format(' using (%s)', v_using); end if;
      if v_check is not null then v_sql := v_sql || format(' with check (%s)', v_check); end if;
      raise notice 'rls_initplan: %.%', p.tablename, p.policyname;
      execute v_sql;
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';

-- ---------- Results release (migration_results_release.sql) ----------
-- Faculty choose when students see their marks. Additive only; RLS unchanged.
alter table public.assignments
  add column if not exists results_released boolean not null default false;
notify pgrst, 'reload schema';

-- =====================================================================
-- Camera proctoring (same as migration_proctoring.sql)
-- =====================================================================
-- Camera + microphone proctoring for remote exams / phone use. Needs the
-- earlier exam-integrity migrations (seb_gate, exam_tracking, seb_networks,
-- seb_reentry); run after them.
--
-- * seb_configs.proctoring_enabled turns it on for every exam locked to that
--   config; snapshot_interval_s sets the routine still interval.
-- * Detection runs on the student's laptop (MediaPipe: faces, head pose /
--   gaze, a phone in frame, someone talking). Only events and small still
--   images leave the laptop: no video or audio recordings.
-- * Stills go to the PRIVATE storage bucket `proctoring` at
--   <assignment id>/<student id>/<time>-<reason>.jpg. A student can only add
--   files to their own folder while their exam is running (no reading, listing,
--   changing or deleting); admins can read.
-- * proctoring_snapshot_stats (admin) uses the storage server's own upload
--   times, so a gap in stills shows up even if the browser was tampered with.
-- Idempotent; the same SQL is appended to schema.sql.

alter table public.seb_configs add column if not exists proctoring_enabled boolean not null default false;
alter table public.seb_configs add column if not exists snapshot_interval_s integer not null default 60;
do $$ begin
  alter table public.seb_configs add constraint seb_configs_snapshot_interval_chk check (snapshot_interval_s between 20 and 600);
exception when duplicate_object then null; end $$;

-- ---------- storage: private bucket + policies ------------------------------

insert into storage.buckets (id, name, public)
values ('proctoring', 'proctoring', false)
on conflict (id) do update set public = false;

-- True while this student's exam is running (and, for a locked exam, they
-- have an active exam session), so stills can only be added during the exam.
create or replace function public.proctoring_upload_ok(p_assignment text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_aid uuid;
begin
  if v_uid is null or p_assignment !~ '^[0-9a-f-]{36}$' then return false; end if;
  v_aid := p_assignment::uuid;
  return exists (
    select 1 from public.assignments a
    where a.id = v_aid
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and now() >= a.starts_at and now() <= a.ends_at + interval '2 minutes'
      and not exists (select 1 from public.submissions s where s.assignment_id = a.id and s.student_id = v_uid)
      and (a.seb_config_id is null or exists (
            select 1 from public.exam_sessions x
            where x.assignment_id = a.id and x.student_id = v_uid and x.status = 'active'))
  );
end $$;
revoke all on function public.proctoring_upload_ok(text) from public, anon;
grant execute on function public.proctoring_upload_ok(text) to authenticated;

drop policy if exists "proctoring student upload" on storage.objects;
drop policy if exists "proctoring admin read" on storage.objects;
drop policy if exists "proctoring admin delete" on storage.objects;
create policy "proctoring student upload" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'proctoring'
    and (storage.foldername(name))[2] = auth.uid()::text
    and public.proctoring_upload_ok((storage.foldername(name))[1])
    and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9]{13}-[a-z_]{1,32}\.jpg$'
  );
create policy "proctoring admin read" on storage.objects for select
  using (bucket_id = 'proctoring' and public.is_admin());
-- Lets an admin delete stills after the review period (privacy).
create policy "proctoring admin delete" on storage.objects for delete
  using (bucket_id = 'proctoring' and public.is_admin());

-- ---------- events: accept the proctoring kinds ------------------------------
-- Same as migration_exam_tracking.sql with the proctoring kinds and their
-- numeric fields (faces, duration_ms) added.
create or replace function public.log_client_events(p_assignment uuid, p_events jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  a public.assignments%rowtype;
  v_session uuid;
  v_existing integer;
  v_ip text := public.request_ip();
  v_ua text := left(coalesce(public.request_header('user-agent'), ''), 400);
  e jsonb;
  n integer := 0;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if jsonb_typeof(p_events) <> 'array' then raise exception 'events must be an array'; end if;
  if jsonb_array_length(p_events) > 100 then raise exception 'too many events in one call'; end if;

  select * into a from public.assignments x
  where x.id = p_assignment
    and (x.is_public or lower(x.assignee_email) = public.current_email())
    and now() >= x.starts_at and now() <= x.ends_at + interval '2 minutes';
  if not found then return 0; end if;

  if a.seb_config_id is not null then
    if not public.exam_session_ok(a.id) then return 0; end if;
    select s.id into v_session from public.exam_sessions s
    where s.assignment_id = a.id and s.student_id = v_uid and s.status = 'active'
      and s.token_hash = public.sha256_hex(coalesce(public.request_header('x-exam-session'), ''));
  end if;

  -- Hard cap per student per assignment, so a script can't fill the table.
  select count(*) into v_existing from public.exam_events
  where assignment_id = a.id and student_id = v_uid and client_ts is not null;
  if v_existing >= 3000 then return 0; end if;

  for e in select * from jsonb_array_elements(p_events) loop
    exit when v_existing + n >= 3000;
    continue when coalesce(e->>'kind', '') not in
      ('paste', 'large_insert', 'copy', 'focus_lost', 'activity', 'multi_screen', 'print_screen', 'tracker_started',
       -- camera / microphone proctoring (migration_proctoring.sql)
       'proctoring_started', 'proctoring_unavailable', 'camera_off', 'no_face', 'multiple_faces',
       'looking_away', 'phone_detected', 'talking',
       -- integrity notice accepted before the exam
       'consent_given');
    e := jsonb_set(e, '{detail}', coalesce(e->'detail', '{}'::jsonb));
    continue when jsonb_typeof(e->'detail') <> 'object';
    continue when length((e->'detail')::text) > 6000;
    -- Numeric / boolean fields the summary view casts must be well-formed.
    continue when exists (
      select 1 from jsonb_each(e->'detail') d
      where (d.key in ('chars', 'away_ms', 'keys', 'lines', 'screens', 'faces', 'duration_ms', 'interval_s')
             and case when jsonb_typeof(d.value) = 'number'
                      then (d.value)::numeric < 0 or (d.value)::numeric > 100000000
                           or (d.value)::numeric <> trunc((d.value)::numeric)
                      else true end)
         or (d.key in ('internal', 'blocked', 'camera', 'typing') and jsonb_typeof(d.value) <> 'boolean')
    );
    continue when coalesce(e->>'at', '') <> '' and (e->>'at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$';
    insert into public.exam_events (assignment_id, student_id, session_id, kind, detail, ip, user_agent, client_ts)
    values (a.id, v_uid, v_session, e->>'kind', e->'detail', v_ip, v_ua,
            coalesce(nullif(e->>'at', '')::timestamptz, now()));
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.log_client_events(uuid, jsonb) from public, anon;
grant execute on function public.log_client_events(uuid, jsonb) to authenticated;

-- ---------- admin: stills per student per exam ------------------------------
drop view if exists public.proctoring_snapshot_stats;
create view public.proctoring_snapshot_stats with (security_invoker = true) as
with s as (
  select (storage.foldername(o.name))[1]::uuid as assignment_id,
         (storage.foldername(o.name))[2]::uuid as student_id,
         o.created_at,
         o.name
  from storage.objects o
  where o.bucket_id = 'proctoring'
    and o.name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/'
), g as (
  select s.*, extract(epoch from s.created_at - lag(s.created_at) over (partition by assignment_id, student_id order by created_at)) as gap_s
  from s
)
select assignment_id, student_id,
       count(*) as stills,
       min(created_at) as first_at,
       max(created_at) as last_at,
       coalesce(max(gap_s), 0)::int as longest_gap_s,
       bool_or(name like '%-registration.jpg') as has_registration_photo
from g
group by assignment_id, student_id;
grant select on public.proctoring_snapshot_stats to authenticated;

-- ---------- summary for admins: + proctoring counters ------------------------
-- Same as migration_seb_reentry.sql, except pastes / largest_paste /
-- pasted_chars now leave out BLOCKED pastes (they never reached the code;
-- pastes_blocked counts them), plus proctoring columns at the end.
drop view if exists public.exam_integrity_summary;
create view public.exam_integrity_summary with (security_invoker = true) as
select
  e.assignment_id,
  e.student_id,
  count(*) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false) and not coalesce((e.detail->>'blocked')::boolean, false)) as pastes,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false) and not coalesce((e.detail->>'blocked')::boolean, false)), 0) as largest_paste,
  coalesce(sum((e.detail->>'chars')::int) filter (where e.kind = 'paste' and not coalesce((e.detail->>'internal')::boolean, false) and not coalesce((e.detail->>'blocked')::boolean, false)), 0) as pasted_chars,
  count(*) filter (where e.kind = 'large_insert') as large_inserts,
  coalesce(max((e.detail->>'chars')::int) filter (where e.kind = 'large_insert'), 0) as largest_insert,
  count(*) filter (where e.kind = 'focus_lost') as focus_losses,
  (coalesce(sum((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000)::bigint as away_seconds,
  coalesce(max((e.detail->>'away_ms')::bigint) filter (where e.kind = 'focus_lost'), 0) / 1000 as longest_away_seconds,
  count(*) filter (where e.kind = 'copy') as copies,
  count(*) filter (where e.kind = 'print_screen') as print_screens,
  bool_or(e.kind = 'multi_screen') as multi_screen,
  coalesce(sum((e.detail->>'keys')::int) filter (where e.kind = 'activity'), 0) as keystrokes,
  count(*) filter (where e.kind = 'activity') as active_minutes,
  count(*) filter (where e.kind = 'blocked_no_seb') as blocked_no_seb,
  count(*) filter (where e.kind in ('blocked_wrong_config', 'blocked_wrong_browser')) as blocked_wrong_config,
  count(*) filter (where e.kind = 'blocked_second_device') as blocked_second_device,
  count(*) filter (where e.kind = 'session_replaced') as device_changes,
  count(*) filter (where e.kind = 'ip_changed') as ip_changes,
  bool_or(e.kind = 'tracker_started') as tracked,
  count(*) filter (where e.kind = 'blocked_wrong_network') as blocked_wrong_network,
  count(*) filter (where e.kind = 'left_allowed_network') as left_allowed_network,
  count(*) filter (where e.kind = 'reentry_requested') as reentry_requests,
  count(*) filter (where e.kind = 'reentry_approved') as reentries,
  count(*) filter (where e.kind = 'reentry_denied') as reentries_denied,
  bool_or(e.kind = 'proctoring_started') as proctored,
  coalesce(max((e.detail->>'interval_s')::int) filter (where e.kind = 'proctoring_started'), 0) as snapshot_interval_s,
  count(*) filter (where e.kind = 'proctoring_unavailable') as proctoring_unavailable,
  count(*) filter (where e.kind = 'camera_off') as camera_off_events,
  (coalesce(sum((e.detail->>'duration_ms')::bigint) filter (where e.kind = 'camera_off'), 0) / 1000)::bigint as camera_off_seconds,
  count(*) filter (where e.kind = 'no_face') as no_face_events,
  (coalesce(sum((e.detail->>'duration_ms')::bigint) filter (where e.kind = 'no_face'), 0) / 1000)::bigint as no_face_seconds,
  count(*) filter (where e.kind = 'multiple_faces') as multiple_faces,
  coalesce(max((e.detail->>'faces')::int) filter (where e.kind = 'multiple_faces'), 0) as max_faces,
  count(*) filter (where e.kind = 'looking_away') as looking_away,
  count(*) filter (where e.kind = 'phone_detected') as phone_detected,
  count(*) filter (where e.kind = 'talking') as talking,
  bool_or(e.kind = 'consent_given') as consent_given,
  count(*) filter (where e.kind = 'paste' and coalesce((e.detail->>'blocked')::boolean, false)) as pastes_blocked,
  coalesce(sum((e.detail->>'chars')::int) filter (where e.kind = 'large_insert'), 0) as inserted_chars,
  coalesce(sum((e.detail->>'chars')::int) filter (where e.kind = 'paste' and coalesce((e.detail->>'internal')::boolean, false)), 0) as internal_pasted_chars
from public.exam_events e
where e.assignment_id is not null and e.student_id is not null
group by e.assignment_id, e.student_id;
grant select on public.exam_integrity_summary to authenticated;

-- ---------- student: does this exam use the camera? ------------------------
create or replace function public.exam_proctoring_settings(p_assignment uuid) returns json
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select json_build_object('enabled', c.proctoring_enabled, 'snapshot_interval_s', c.snapshot_interval_s)
       from public.assignments a join public.seb_configs c on c.id = a.seb_config_id
      where a.id = p_assignment
        and (a.is_public or lower(a.assignee_email) = public.current_email())),
    json_build_object('enabled', false, 'snapshot_interval_s', 60))
$$;
revoke all on function public.exam_proctoring_settings(uuid) from public, anon;
grant execute on function public.exam_proctoring_settings(uuid) to authenticated;

-- ---------- admin: how much code appeared vs how much was typed ---------------
-- Final submitted code size minus the starter code, per coding submission
-- (quizzes excluded: their answers are clicks). Whitespace is not counted:
-- auto-indent and Tab add spaces without matching keystrokes. Compared in the app
-- (src/lib/integrity.ts) with keystrokes + pastes + logged inserts; a large
-- unexplained part means code arrived some other way (auto-typer, tracking
-- switched off, typed from another device).
drop view if exists public.submission_code_growth;
create view public.submission_code_growth with (security_invoker = true) as
select s.id as submission_id, s.assignment_id, s.student_id,
       case when jsonb_typeof(s.files) = 'object'
            then coalesce((select sum(length(regexp_replace(v, '\s', '', 'g'))) from jsonb_each_text(s.files) f(k, v)), 0)
            else 0 end::int as final_chars,
       case when jsonb_typeof(p.starter_files) = 'object'
            then coalesce((select sum(length(regexp_replace(v, '\s', '', 'g'))) from jsonb_each_text(p.starter_files) f(k, v)), 0)
            else 0 end::int as starter_chars
from public.submissions s
join public.assignments a on a.id = s.assignment_id
join public.projects p on p.id = a.project_id
where coalesce(p.project_type, 'html') <> 'quiz';
grant select on public.submission_code_growth to authenticated;

notify pgrst, 'reload schema';

-- =====================================================================
-- Attendance during the exam (same as migration_attendance_during.sql)
-- =====================================================================
-- Attendance taken DURING the exam. Needs migration_exam_admission.sql (run
-- after it). Idempotent; the same SQL is appended to schema.sql.
--
-- Today an exam with require_admission = true is an ENTRY GATE: students
-- wait until the invigilator marks them Present. With one invigilator and
-- 200 students that queue is too slow. This adds a second mode:
--
--   require_admission = false                         -> no attendance
--   require_admission = true,  attendance_during = false -> entry gate (unchanged)
--   require_admission = true,  attendance_during = true  -> attendance during the exam
--
-- In "during" mode:
--   * every assigned student can open the exam, autosave and submit at once
--     (SEB, camera and time-window rules still apply);
--   * the invigilator marks Present / Absent on the sheet at any time, also
--     after the exam until results are released;
--   * ONLY a submission whose student is marked Present counts. Not marked
--     by the end = not counted. Marked Absent does NOT lock the student out:
--     their work keeps saving, and if the mark is corrected to Present it
--     counts again with all its work;
--   * a student can read their own attendance status (never anyone else's);
--     a student who is not Present cannot read their marks.
--
-- DATA SAFETY:
--   * Additive only: two columns with defaults (metadata-only change, no
--     table rewrite), new functions and one view. No table or column is
--     dropped, and no submission, draft, grade or attendance row is deleted
--     or rewritten. Existing exams keep attendance_during = false, so they
--     behave exactly as before.
--   * "Counted" is never stored: it is worked out from the attendance mark
--     whenever it is read, so changing a mark never touches the submission.
--   * In "during" mode, "Clear" sets the mark back to "not marked" instead of
--     deleting the row, so the time the student opened the exam is kept.
--   * Re-running this file changes nothing.

-- ---------- columns ------------------------------------------------------------

alter table public.assignments
  add column if not exists attendance_during boolean not null default false;
-- Same as migration_results_release.sql (in case that one has not run yet).
alter table public.assignments
  add column if not exists results_released boolean not null default false;

-- ---------- who may work on the exam -------------------------------------------
-- Used by the project/asset read policies (through exam_admission_ok) and by
-- the draft and submission write policies. In "during" mode nobody waits to
-- be let in, so it is true for every assigned student (the policies still
-- check the assignment, the time window and Safe Exam Browser).
-- In entry-gate mode it is unchanged: true only when marked Present.
create or replace function public.exam_admitted(p_assignment uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.assignments a
    where a.id = p_assignment and a.attendance_during
  ) or exists (
    select 1 from public.exam_attendance t
    where t.assignment_id = p_assignment
      and t.email = public.current_email()
      and t.status = 'present'
  )
$$;
revoke all on function public.exam_admitted(uuid) from public, anon;
grant execute on function public.exam_admitted(uuid) to authenticated;

-- ---------- does this submission count? -----------------------------------------
-- True unless the exam takes attendance during the exam and the student is
-- not marked Present. Entry-gate and no-attendance exams always count, as
-- before.
create or replace function public.attendance_counted(p_assignment uuid, p_student uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when not exists (
      select 1 from public.assignments a
      where a.id = p_assignment and a.require_admission and a.attendance_during
    ) then true
    else exists (
      select 1
      from public.assignments a
      join public.profiles p on p.id = p_student
      join public.exam_attendance t
        on t.assignment_id = a.id
       and t.email = case when a.is_public then lower(p.email) else lower(a.assignee_email) end
      where a.id = p_assignment and t.status = 'present'
    )
  end
$$;
revoke all on function public.attendance_counted(uuid, uuid) from public, anon;
grant execute on function public.attendance_counted(uuid, uuid) to authenticated;

-- A student reads their own grade only when their submission counts.
-- (Admins keep reading every grade through evaluations_admin_all.)
drop policy if exists evaluations_self_read on public.evaluations;
create policy evaluations_self_read on public.evaluations for select using (
  exists (
    select 1 from public.submissions s
    where s.id = evaluations.submission_id
      and s.student_id = (select auth.uid())
      and public.attendance_counted(s.assignment_id, s.student_id)
  )
);

-- ---------- admin: attendance per submission -----------------------------------
-- One row per submission of a "during" exam. Submissions of other exams are
-- not listed: they always count. security_invoker: it reads with the
-- caller's rights, so only admins see attendance (students see nothing
-- useful here; they use my_exam_attendance).
create or replace view public.submission_attendance with (security_invoker = true) as
select
  s.id as submission_id,
  s.assignment_id,
  s.student_id,
  case when t.status in ('present', 'absent') then t.status else 'unmarked' end as attendance,
  coalesce(t.status = 'present', false) as counted,
  t.marked_at
from public.submissions s
join public.assignments a
  on a.id = s.assignment_id and a.require_admission and a.attendance_during
left join public.profiles p on p.id = s.student_id
left join public.exam_attendance t
  on t.assignment_id = s.assignment_id
 and t.email = case when a.is_public then lower(p.email) else lower(a.assignee_email) end;
revoke all on public.submission_attendance from public, anon;
grant select on public.submission_attendance to authenticated;

-- ---------- student: my attendance ----------------------------------------------
-- Status per "during" exam assigned to the signed-in student:
-- unmarked | present | absent. p_assignment = null lists them all (Home page).
create or replace function public.my_exam_attendance(p_assignment uuid default null)
returns table (assignment_id uuid, status text)
language sql stable security definer set search_path = public as $$
  select a.id,
         case when t.status in ('present', 'absent') then t.status else 'unmarked' end
  from public.assignments a
  left join public.exam_attendance t
    on t.assignment_id = a.id and t.email = public.current_email()
  where a.require_admission and a.attendance_during
    and (a.is_public or lower(a.assignee_email) = public.current_email())
    and (p_assignment is null or a.id = p_assignment)
$$;
revoke all on function public.my_exam_attendance(uuid) from public, anon;
grant execute on function public.my_exam_attendance(uuid) to authenticated;

-- Called when the student opens a "during" exam: records the first time they
-- opened it (and their IP) so the sheet shows who is working. Never blocks.
-- Returns {status: unmarked | present | absent | not_during | not_assigned}.
create or replace function public.exam_attendance_checkin(p_assignment uuid) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_email text := public.current_email();
  a public.assignments%rowtype;
  v_status text;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  select * into a from public.assignments x
  where x.id = p_assignment and (x.is_public or lower(x.assignee_email) = v_email);
  if not found then return json_build_object('status', 'not_assigned'); end if;
  if not (a.require_admission and a.attendance_during) then
    return json_build_object('status', 'not_during');
  end if;

  if now() >= a.starts_at and now() <= a.ends_at + interval '2 minutes' then
    -- 'waiting' = not marked yet (it never blocks in this mode).
    insert into public.exam_attendance as ea (assignment_id, email, status, requested_at, last_attempt_at, ip)
    values (a.id, v_email, 'waiting', now(), now(), public.request_ip())
    on conflict (assignment_id, email) do update
      set requested_at = coalesce(ea.requested_at, now()),
          last_attempt_at = now(),
          ip = public.request_ip();
  end if;

  select t.status into v_status from public.exam_attendance t
  where t.assignment_id = a.id and t.email = v_email;
  return json_build_object('status',
    case when v_status in ('present', 'absent') then v_status else 'unmarked' end);
end $$;
revoke all on function public.exam_attendance_checkin(uuid) from public, anon;
grant execute on function public.exam_attendance_checkin(uuid) to authenticated;

-- ---------- invigilator: mark Present / Absent / clear --------------------------
-- Same as migration_exam_admission.sql, plus for "during" exams:
--   * Absent does not end the student's exam session (they keep working;
--     their submission just does not count);
--   * Clear sets the mark back to "not marked" (row kept);
--   * marks are locked once results are released (hide results to change).
create or replace function public.set_exam_attendance(p_assignment uuid, p_email text, p_status text) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  a public.assignments%rowtype;
  v_during boolean;
  v_student uuid;
  v_by text;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  if p_status is not null and p_status not in ('present', 'absent') then
    return json_build_object('ok', false, 'reason', 'bad_status');
  end if;
  select * into a from public.assignments x
  where x.id = p_assignment and (x.is_public or lower(x.assignee_email) = v_email);
  if not found or v_email = '' then return json_build_object('ok', false, 'reason', 'not_assigned'); end if;
  v_during := a.require_admission and a.attendance_during;

  if v_during and a.results_released then
    return json_build_object('ok', false, 'reason', 'results_released');
  end if;

  if p_status is null then
    if v_during then
      update public.exam_attendance
         set status = 'waiting', marked_at = now(), marked_by = auth.uid()
       where assignment_id = a.id and email = v_email;
    else
      delete from public.exam_attendance where assignment_id = a.id and email = v_email;
    end if;
  else
    insert into public.exam_attendance (assignment_id, email, status, marked_at, marked_by)
    values (a.id, v_email, p_status, now(), auth.uid())
    on conflict (assignment_id, email) do update
      set status = excluded.status, marked_at = now(), marked_by = auth.uid();
  end if;

  select id into v_student from public.profiles where lower(email) = v_email;
  if p_status = 'absent' and v_student is not null and not v_during then
    update public.exam_sessions
       set status = 'revoked', ended_at = now(), end_reason = 'marked_absent'
     where assignment_id = a.id and student_id = v_student and status = 'active';
  end if;

  select email into v_by from public.profiles where id = auth.uid();
  if v_student is not null then
    perform public.log_exam_event(a.id, v_student, null,
      case p_status when 'present' then 'admitted' when 'absent' then 'marked_absent' else 'attendance_cleared' end,
      jsonb_build_object('by', coalesce(v_by, ''), 'during', v_during));
  end if;
  return json_build_object('ok', true);
end $$;
revoke all on function public.set_exam_attendance(uuid, text, text) from public, anon;
grant execute on function public.set_exam_attendance(uuid, text, text) to authenticated;

notify pgrst, 'reload schema';

-- ---------- attendance sync across parts of one sitting (migration_attendance_sync.sql) ----------
-- Attendance marked once covers every part of the same sitting.
-- Needs migration_attendance_during.sql. Idempotent; the same SQL is appended
-- to schema.sql.
--
-- A student with two parts at the same time (e.g. "quiz part 1" and "coding
-- part 2") has two assignments, so attendance used to be marked twice. Now,
-- when an exam is in "during" mode, marking / changing / clearing a student
-- also does the same for that student's OTHER assignments in the same
-- sitting: same email, same start and end time, same Safe Exam Browser
-- config, attendance during the exam, results not yet released.
--
-- DATA SAFETY:
--   * Only the function body changes; no table, column, row or policy is
--     added, removed or rewritten by running this file.
--   * Marks that already exist are not copied or changed until the next mark.
--   * Submissions, drafts and grades are never touched. "Counted" is still
--     worked out from the attendance mark (attendance_counted).
--   * Exams with attendance off or "before the exam" (entry gate) behave
--     exactly as before: nothing is synced.

create or replace function public.set_exam_attendance(p_assignment uuid, p_email text, p_status text) returns json
language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  a public.assignments%rowtype;
  s public.assignments%rowtype;
  v_during boolean;
  v_student uuid;
  v_by text;
begin
  if not public.is_admin() then raise exception 'not allowed'; end if;
  if p_status is not null and p_status not in ('present', 'absent') then
    return json_build_object('ok', false, 'reason', 'bad_status');
  end if;
  select * into a from public.assignments x
  where x.id = p_assignment and (x.is_public or lower(x.assignee_email) = v_email);
  if not found or v_email = '' then return json_build_object('ok', false, 'reason', 'not_assigned'); end if;
  v_during := a.require_admission and a.attendance_during;

  if v_during and a.results_released then
    return json_build_object('ok', false, 'reason', 'results_released');
  end if;

  if p_status is null then
    if v_during then
      update public.exam_attendance
         set status = 'waiting', marked_at = now(), marked_by = auth.uid()
       where assignment_id = a.id and email = v_email;
    else
      delete from public.exam_attendance where assignment_id = a.id and email = v_email;
    end if;
  else
    insert into public.exam_attendance (assignment_id, email, status, marked_at, marked_by)
    values (a.id, v_email, p_status, now(), auth.uid())
    on conflict (assignment_id, email) do update
      set status = excluded.status, marked_at = now(), marked_by = auth.uid();
  end if;

  select id into v_student from public.profiles where lower(email) = v_email;
  if p_status = 'absent' and v_student is not null and not v_during then
    update public.exam_sessions
       set status = 'revoked', ended_at = now(), end_reason = 'marked_absent'
     where assignment_id = a.id and student_id = v_student and status = 'active';
  end if;

  select email into v_by from public.profiles where id = auth.uid();
  if v_student is not null then
    perform public.log_exam_event(a.id, v_student, null,
      case p_status when 'present' then 'admitted' when 'absent' then 'marked_absent' else 'attendance_cleared' end,
      jsonb_build_object('by', coalesce(v_by, ''), 'during', v_during));
  end if;

  -- Same sitting, other parts: mirror the mark (only in "during" mode).
  if v_during and not a.is_public then
    for s in
      select * from public.assignments x
      where x.id <> a.id
        and not x.is_public
        and lower(x.assignee_email) = v_email
        and x.starts_at = a.starts_at
        and x.ends_at = a.ends_at
        and x.seb_config_id is not distinct from a.seb_config_id
        and x.require_admission and x.attendance_during
        and not x.results_released
    loop
      if p_status is null then
        update public.exam_attendance
           set status = 'waiting', marked_at = now(), marked_by = auth.uid()
         where assignment_id = s.id and email = v_email;
      else
        insert into public.exam_attendance (assignment_id, email, status, marked_at, marked_by)
        values (s.id, v_email, p_status, now(), auth.uid())
        on conflict (assignment_id, email) do update
          set status = excluded.status, marked_at = now(), marked_by = auth.uid();
      end if;
      if v_student is not null then
        perform public.log_exam_event(s.id, v_student, null,
          case p_status when 'present' then 'admitted' when 'absent' then 'marked_absent' else 'attendance_cleared' end,
          jsonb_build_object('by', coalesce(v_by, ''), 'during', true, 'synced_from', a.id));
      end if;
    end loop;
  end if;

  return json_build_object('ok', true);
end $$;
revoke all on function public.set_exam_attendance(uuid, text, text) from public, anon;
grant execute on function public.set_exam_attendance(uuid, text, text) to authenticated;

notify pgrst, 'reload schema';

-- =====================================================================
-- Security hardening (same as migration_security_hardening.sql). Keep LAST.
-- =====================================================================
-- Security hardening. Needs every earlier migration (it replaces a policy from
-- migration_attendance_during.sql, so run this one LAST; if you ever re-run
-- that file, run this one again after it).
--
-- 1. The policy that let a student update their own profile row read the
--    profiles table from inside its own check, so Postgres refused EVERY
--    profile update ("infinite recursion"), an admin's too. Repairing it as
--    written would let students change their `email`, and exams are assigned by
--    email. Nothing in the app edits a student's own profile, so the policy is
--    removed: students read their profile, admins can edit profiles again.
-- 2. A student could read their marks and feedback through the API before
--    faculty pressed "Release results": only the page hid them. The database
--    now checks results_released.
-- 3. A student could choose the "submitted at" time and the "auto-collected"
--    flag of their own submission. The server now sets both.
-- 4. The proctoring bucket accepts only small JPEG stills.
-- 5. Shared counters for the grade-submission function: a rate limit per
--    person and a pause switch for when Gemini keeps failing. They live in the
--    database because every function call may run on a different server.
--
-- DATA SAFETY: no submission, draft, grade or attendance row is changed or
-- deleted. Two small tables are added. Idempotent; the same SQL is appended to
-- schema.sql.

-- ---------- 1. students cannot edit their own profile row -------------------
drop policy if exists profiles_self_update on public.profiles;

-- ---------- 2. marks only after they are released ----------------------------
drop policy if exists evaluations_self_read on public.evaluations;
create policy evaluations_self_read on public.evaluations for select using (
  exists (
    select 1
    from public.submissions s
    join public.assignments a on a.id = s.assignment_id
    where s.id = evaluations.submission_id
      and s.student_id = (select auth.uid())
      and a.results_released
      and public.attendance_counted(s.assignment_id, s.student_id)
  )
);

-- ---------- 3. the server decides when a submission arrived ------------------
-- Not security definer on purpose: current_user is then the API role for a
-- student's insert, and the table owner for collect_expired_drafts() and
-- backup restores, which keep the values they set.
create or replace function public.on_submission_stamp() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user in ('authenticated', 'anon') then
    new.submitted_at := now();
    new.auto_collected := false;
  end if;
  return new;
end $$;
revoke all on function public.on_submission_stamp() from public, anon, authenticated;
drop trigger if exists submissions_stamp on public.submissions;
create trigger submissions_stamp before insert on public.submissions
  for each row execute function public.on_submission_stamp();

-- ---------- 4. proctoring stills: small JPEGs only ---------------------------
-- The app uploads 320x240 JPEGs (about 20 KB).
update storage.buckets
   set file_size_limit = 1048576, allowed_mime_types = array['image/jpeg']
 where id = 'proctoring';

-- ---------- 5. rate limit + pause switch for the AI function -----------------
create table if not exists public.api_rate_limits (
  key text primary key,
  window_start timestamptz not null default now(),
  hits integer not null default 0
);
create table if not exists public.service_health (
  name text primary key,
  failures integer not null default 0,
  open_until timestamptz,          -- calls are paused until then
  updated_at timestamptz not null default now()
);
-- No policies: only the service role (edge functions) uses them.
alter table public.api_rate_limits enable row level security;
alter table public.service_health  enable row level security;

-- Counts one call; false when the caller is over the limit for this window.
create or replace function public.take_rate_limit(p_key text, p_max integer, p_window_s integer) returns boolean
language sql volatile security definer set search_path = public as $$
  insert into public.api_rate_limits as r (key, window_start, hits)
  values (p_key, now(), 1)
  on conflict (key) do update set
    hits = case when r.window_start <= now() - make_interval(secs => p_window_s) then 1 else r.hits + 1 end,
    window_start = case when r.window_start <= now() - make_interval(secs => p_window_s) then now() else r.window_start end
  returning hits <= p_max
$$;

-- Seconds left in the pause; 0 = the service may be called.
create or replace function public.service_paused_for(p_name text) returns integer
language sql stable security definer set search_path = public as $$
  select coalesce((
    select greatest(0, ceil(extract(epoch from open_until - now())))::integer
    from public.service_health where name = p_name
  ), 0)
$$;

-- Records the outcome of a call. Five failures in a row pause the service for
-- a minute; after the pause one more failure pauses it again, one success
-- clears it.
create or replace function public.report_service(p_name text, p_ok boolean) returns void
language sql volatile security definer set search_path = public as $$
  insert into public.service_health as h (name, failures, open_until, updated_at)
  values (p_name, case when p_ok then 0 else 1 end, null, now())
  on conflict (name) do update set
    failures = case when p_ok then 0 else least(h.failures + 1, 5) end,
    open_until = case when p_ok then null
                      when h.failures + 1 >= 5 then now() + interval '60 seconds'
                      else h.open_until end,
    updated_at = now()
$$;

revoke all on function public.take_rate_limit(text, integer, integer) from public, anon, authenticated;
revoke all on function public.service_paused_for(text)               from public, anon, authenticated;
revoke all on function public.report_service(text, boolean)          from public, anon, authenticated;
grant execute on function public.take_rate_limit(text, integer, integer) to service_role;
grant execute on function public.service_paused_for(text)                to service_role;
grant execute on function public.report_service(text, boolean)           to service_role;

notify pgrst, 'reload schema';

-- =====================================================================
-- Indexes, two-factor login, switches, error reports (same as migration_indexes_flags_errors_2fa.sql)
-- =====================================================================
-- Indexes, two-factor login, feature switches, error reports, health check.
-- Run after migration_security_hardening.sql (it uses that file's rate limit).
--
-- 1. Indexes for lookups that read whole tables, above all a student's own
--    submissions, which the home page asks for on every visit.
-- 2. Two-factor login is enforced here, not only on the page: an admin who has
--    set it up counts as an admin only after entering the code. A stolen
--    password alone then opens nothing. Admins who have not set it up are not
--    affected.
-- 3. feature_flags: switches an admin can turn off in one click
--    (Admin → System). A missing switch counts as on.
-- 4. client_errors: what broke in someone's browser, without who it was.
-- 5. app_health(): lets the scheduled check see that the database answers and
--    whether errors are piling up.
-- 6. Signed-out visitors can no longer read any table. Before, anyone with the
--    site's public key could list the assignments published to everyone (their
--    times and settings; the exam itself was already refused).
--
-- DATA SAFETY: no existing row is changed or deleted. Building the indexes
-- pauses writes for a moment, so run it when no exam is running. Idempotent;
-- the same SQL is appended to schema.sql.

-- ---------- 0. stop here if the login tables can't be read -------------------
-- is_admin() below reads auth.mfa_factors. If that were not allowed, every
-- admin check would fail, so nothing is changed in that case.
do $$ begin
  if not has_table_privilege('auth.mfa_factors', 'select') then
    raise exception 'This role cannot read auth.mfa_factors. Run this in the Supabase SQL Editor.';
  end if;
end $$;

-- ---------- 1. indexes --------------------------------------------------------
create index if not exists submissions_student_idx   on public.submissions (student_id);
create index if not exists submissions_recent_idx    on public.submissions (submitted_at desc, id);
create index if not exists assignments_ends_idx      on public.assignments (ends_at, starts_at);
create index if not exists assignments_project_idx   on public.assignments (project_id);
create index if not exists project_assets_project_idx on public.project_assets (project_id);
create index if not exists drafts_student_idx        on public.submission_drafts (student_id);
create index if not exists draft_versions_student_idx on public.submission_draft_versions (student_id);
create index if not exists draft_heads_student_idx   on public.draft_version_heads (student_id);
create index if not exists exam_sessions_student_idx on public.exam_sessions (student_id);
create index if not exists exam_events_by_student_idx on public.exam_events (student_id);
create index if not exists exam_events_session_idx   on public.exam_events (session_id);
create index if not exists exam_challenges_assignment_idx on public.exam_challenges (assignment_id);
create index if not exists exam_challenges_student_idx on public.exam_challenges (student_id);
create index if not exists exam_reentry_assignment_idx on public.exam_reentry_requests (assignment_id);
create index if not exists exam_reentry_student_idx  on public.exam_reentry_requests (student_id);

-- ---------- 2. two-factor login ------------------------------------------------
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles where id = auth.uid() and role = 'admin'
  ) and (
    coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
    or not exists (select 1 from auth.mfa_factors where user_id = auth.uid() and status = 'verified')
  )
$$;

-- ---------- 3. feature switches -------------------------------------------------
create table if not exists public.feature_flags (
  key text primary key,
  enabled boolean not null default true,
  label text not null,
  description text not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id) on delete set null
);
insert into public.feature_flags (key, label, description) values
  ('ai_grading', 'AI grading', 'Gemini grades code and written quiz answers. Off: everything waits for a teacher.'),
  ('camera_proctoring', 'Camera proctoring', 'Camera and microphone checks in exams that require them. Off: those exams open without a camera.'),
  ('sign_ups', 'New accounts', 'Anyone can create a student account. Off: only existing accounts can sign in.'),
  ('error_reports', 'Error reports', 'Browsers report crashes to the list below.')
on conflict (key) do update set label = excluded.label, description = excluded.description;

alter table public.feature_flags enable row level security;
drop policy if exists feature_flags_admin_read  on public.feature_flags;
drop policy if exists feature_flags_admin_write on public.feature_flags;
create policy feature_flags_admin_read  on public.feature_flags for select using ((select public.is_admin()));
create policy feature_flags_admin_write on public.feature_flags for update
  using ((select public.is_admin())) with check ((select public.is_admin()));
-- Only the switch itself can be changed; the trigger records who did it.
revoke insert, update, delete on public.feature_flags from anon, authenticated;
grant update (enabled) on public.feature_flags to authenticated;

create or replace function public.on_feature_flag_change() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;
revoke all on function public.on_feature_flag_change() from public, anon, authenticated;
drop trigger if exists feature_flags_stamp on public.feature_flags;
create trigger feature_flags_stamp before update of enabled on public.feature_flags
  for each row execute function public.on_feature_flag_change();

create or replace function public.flag_on(p_key text) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select enabled from public.feature_flags where key = p_key), true)
$$;
revoke all on function public.flag_on(text) from public, anon, authenticated;
grant execute on function public.flag_on(text) to service_role;

-- Same as migration_proctoring.sql plus the switch.
create or replace function public.exam_proctoring_settings(p_assignment uuid) returns json
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select json_build_object('enabled', c.proctoring_enabled and public.flag_on('camera_proctoring'), 'snapshot_interval_s', c.snapshot_interval_s)
       from public.assignments a join public.seb_configs c on c.id = a.seb_config_id
      where a.id = p_assignment
        and (a.is_public or lower(a.assignee_email) = public.current_email())),
    json_build_object('enabled', false, 'snapshot_interval_s', 60))
$$;

create or replace function public.on_sign_up_allowed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not public.flag_on('sign_ups') then
    raise exception 'New accounts are switched off';
  end if;
  return new;
end $$;
revoke all on function public.on_sign_up_allowed() from public, anon, authenticated;
drop trigger if exists sign_up_allowed on auth.users;
create trigger sign_up_allowed before insert on auth.users
  for each row execute function public.on_sign_up_allowed();

-- ---------- 4. error reports ----------------------------------------------------
create table if not exists public.client_errors (
  id bigint generated always as identity primary key,
  fingerprint text not null unique,     -- the same error is one row, counted
  message text not null,
  stack text,
  page text,
  release text,
  browser text,
  hits integer not null default 1,
  recent_hits integer not null default 1,           -- since recent_since
  recent_since timestamptz not null default now(),  -- starts again after an hour
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  resolved_at timestamptz                           -- cleared if it comes back
);
create index if not exists client_errors_recent_idx on public.client_errors (last_seen desc);
alter table public.client_errors enable row level security;
drop policy if exists client_errors_admin on public.client_errors;
create policy client_errors_admin on public.client_errors for all
  using ((select public.is_admin())) with check ((select public.is_admin()));

-- Called by any browser, signed in or not (the login page can break too), so
-- it is limited per person and for all signed-out visitors together, and every
-- text is cut short. No user id, name or email is stored.
create or replace function public.report_client_error(
  p_message text, p_stack text default null, p_page text default null, p_release text default null, p_browser text default null
) returns void
language plpgsql volatile security definer set search_path = public as $$
begin
  if coalesce(p_message, '') = '' or not public.flag_on('error_reports') then return; end if;
  if not public.take_rate_limit('error:' || coalesce(auth.uid()::text, 'signed-out'),
                                case when auth.uid() is null then 100 else 20 end, 3600) then return; end if;
  insert into public.client_errors as e (fingerprint, message, stack, page, release, browser)
  values (md5(left(p_message, 300) || '|' || coalesce(left(p_page, 200), '')),
          left(p_message, 300), left(p_stack, 2000), left(p_page, 200), left(p_release, 60), left(p_browser, 200))
  on conflict (fingerprint) do update set
    hits = e.hits + 1,
    recent_hits  = case when e.recent_since < now() - interval '1 hour' then 1 else e.recent_hits + 1 end,
    recent_since = case when e.recent_since < now() - interval '1 hour' then now() else e.recent_since end,
    last_seen = now(), resolved_at = null,
    stack = excluded.stack, release = excluded.release, browser = excluded.browser;
  delete from public.client_errors where last_seen < now() - interval '60 days';
end $$;
revoke all on function public.report_client_error(text, text, text, text, text) from public;
grant execute on function public.report_client_error(text, text, text, text, text) to anon, authenticated;

-- ---------- 5. health check -------------------------------------------------------
create or replace function public.app_health() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object('ok', true, 'errors_last_hour', coalesce((
    select sum(recent_hits) from public.client_errors
    where resolved_at is null and last_seen > now() - interval '1 hour'), 0))
$$;
revoke all on function public.app_health() from public;
grant execute on function public.app_health() to anon, authenticated;

-- ---------- 6. nothing for signed-out visitors ------------------------------------
-- The app reads tables only after sign-in; row security still decides which rows.
revoke all on all tables in schema public from anon;

notify pgrst, 'reload schema';

-- =====================================================================
-- Limits, failed-grading queue, history (same as migration_3_limits_grading_queue_versions.sql)
-- =====================================================================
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

-- =====================================================================
-- Exams with sets (same as migration_4_exams_with_sets.sql)
-- =====================================================================
-- Migration 4: exams with sets and numbered questions.
-- Run after migration_3_limits_grading_queue_versions.sql.
--
-- An exam ("JU End Sem") has sets (A, B, ...) and each set has questions
-- (1, 2, ...). A question is still a project with its own assignment,
-- submission and grade per student; the three new columns say where it belongs.
-- Different students get different sets.
--
-- 1. exams, and exam_id / exam_set / question_no on projects.
-- 2. my_exam_questions(): tells a student which of their assignments form one
--    exam. It works before the exam opens and before Safe Exam Browser is
--    checked, while the projects themselves are still hidden, so it returns no
--    question titles or texts.
-- 3. exam_session_ok(): the Safe Exam Browser session of one question also
--    opens the other questions of the same exam, set and time, so a student
--    starts the exam once.
--
-- DATA SAFETY: no existing row is changed or deleted. Existing projects stay
-- outside any exam (the new columns are empty). Deleting an exam never deletes
-- its questions. Idempotent; the same SQL is appended to schema.sql.

-- ---------- 1. exams -------------------------------------------------------------
create table if not exists public.exams (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(btrim(title)) between 1 and 200),
  created_by uuid references public.profiles(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
alter table public.exams enable row level security;
drop policy if exists exams_admin_all on public.exams;
create policy exams_admin_all on public.exams for all
  using ((select public.is_admin())) with check ((select public.is_admin()));
revoke all on public.exams from anon;

alter table public.projects add column if not exists exam_id uuid references public.exams(id) on delete set null;
alter table public.projects add column if not exists exam_set text;
alter table public.projects add column if not exists question_no integer;
alter table public.projects drop constraint if exists exam_question_place;
alter table public.projects add constraint exam_question_place
  check (exam_id is null or (exam_set is not null and exam_set ~ '^[A-Z]$' and question_no is not null and question_no between 1 and 100)) not valid;
create index if not exists projects_exam_idx on public.projects (exam_id) where exam_id is not null;

-- ---------- 2. which of my assignments form one exam ------------------------------
-- With an assignment: only the questions of that same exam, set, time and Safe
-- Exam Browser file. Nothing for assignments outside an exam.
create or replace function public.my_exam_questions(p_assignment uuid default null)
returns table (assignment_id uuid, exam_id uuid, exam_title text, exam_set text, question_no integer)
language sql stable security definer set search_path = public as $$
  select a.id, e.id, e.title, p.exam_set, p.question_no
  from public.assignments a
  join public.projects p on p.id = a.project_id
  join public.exams e on e.id = p.exam_id
  where (a.is_public or lower(a.assignee_email) = (select public.current_email()))
    and (p_assignment is null or exists (
      select 1 from public.assignments b join public.projects q on q.id = b.project_id
      where b.id = p_assignment
        and (b.is_public or lower(b.assignee_email) = (select public.current_email()))
        and q.exam_id = p.exam_id and q.exam_set = p.exam_set
        and b.starts_at = a.starts_at and b.ends_at = a.ends_at
        and b.seb_config_id is not distinct from a.seb_config_id))
  order by p.question_no, p.created_at, a.id
$$;
revoke all on function public.my_exam_questions(uuid) from public, anon;
grant execute on function public.my_exam_questions(uuid) to authenticated;

-- ---------- 3. one Safe Exam Browser session per exam -------------------------------
-- Same as migration_exam_session_same_sitting_window.sql, plus the second part.
create or replace function public.exam_session_ok(p_assignment uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1
    from public.exam_sessions s
    join public.assignments a on a.id = s.assignment_id
    where s.assignment_id = p_assignment
      and s.student_id = auth.uid()
      and s.status = 'active'
      and now() <= a.ends_at + interval '2 minutes'
      and exists (
        select 1
        from public.exam_sessions t
        join public.assignments ta on ta.id = t.assignment_id
        where t.student_id = auth.uid()
          and t.token_hash = public.sha256_hex(coalesce(public.request_header('x-exam-session'), ''))
          and (t.id = s.id
               or (t.status in ('active', 'ended')
                   and a.seb_config_id is not null
                   and ta.seb_config_id = a.seb_config_id
                   and t.started_at >= a.starts_at - interval '6 hours'
                   and t.started_at <= a.ends_at))
      )
  )
  -- Another question of the same exam: the session was started on one of them.
  -- Ended by handing that one in still counts, or a second try after a lost
  -- answer could not hand in the rest; released or replaced does not.
  or exists (
    select 1
    from public.exam_sessions t
    join public.assignments ta on ta.id = t.assignment_id
    join public.projects tp on tp.id = ta.project_id
    join public.assignments a on a.id = p_assignment
    join public.projects p on p.id = a.project_id
    where t.student_id = auth.uid()
      and t.token_hash = public.sha256_hex(coalesce(public.request_header('x-exam-session'), ''))
      and (t.status = 'active' or (t.status = 'ended' and t.end_reason = 'submitted'))
      and (a.is_public or lower(a.assignee_email) = public.current_email())
      and p.exam_id = tp.exam_id and p.exam_set = tp.exam_set
      and a.seb_config_id = ta.seb_config_id
      and a.starts_at = ta.starts_at and a.ends_at = ta.ends_at
      and now() <= a.ends_at + interval '2 minutes'
  )
$$;
revoke all on function public.exam_session_ok(uuid) from public, anon;
grant execute on function public.exam_session_ok(uuid) to authenticated;

insert into public.schema_migrations (version, name) values (4, 'exams_with_sets')
on conflict (version) do nothing;

notify pgrst, 'reload schema';
