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
