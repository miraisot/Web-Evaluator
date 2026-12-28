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
