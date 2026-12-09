-- Same-sitting exam token, limited to the same exam window.
--
-- Builds on migration_exam_session_same_sitting.sql. That version accepts the
-- token of this student's session of ANY assignment with the same SEB config,
-- even one from an earlier day. This one only accepts a token from a session
-- that started at most 6 hours before this part opened and before it closes,
-- i.e. the same sitting. The student still needs a live session for this
-- part, and revoked sessions never count.
--
-- Safe to run more than once. Replaces one function; no table or row changes.
-- To go back, run migration_exam_session_same_sitting.sql again.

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
