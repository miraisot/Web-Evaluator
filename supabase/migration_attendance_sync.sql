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
