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
