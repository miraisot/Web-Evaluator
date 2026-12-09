-- Exam session check that accepts the token of another part of the same sitting.
--
-- Applied to the live database by hand on 2026-12-07 during the Hitech
-- bi-weekly 4 exam, and recorded here so a later run of schema.sql keeps it.
--
-- Why: a student who moved from Part 1 to Part 2 in the same Safe Exam
-- Browser window could still send Part 1's token. Part 2's drafts were then
-- refused ("new row violates row-level security policy for table
-- submission_drafts"). The check still needs a live (active) session for THIS
-- part; it only also accepts, as proof, a token of this student's active or
-- submitted (ended) session of an assignment using the same SEB config.
-- Revoked sessions (re-entry approved elsewhere, marked absent) never count.
--
-- Safe to run more than once. Replaces one function; no table or row changes.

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
                   and ta.seb_config_id = a.seb_config_id))
      )
  )
$$;
revoke all on function public.exam_session_ok(uuid) from public, anon;
grant execute on function public.exam_session_ok(uuid) to authenticated;
