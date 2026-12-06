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
