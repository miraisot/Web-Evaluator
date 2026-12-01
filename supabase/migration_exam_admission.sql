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
