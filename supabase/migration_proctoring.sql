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
