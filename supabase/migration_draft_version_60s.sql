-- Draft history: record a version at most once every 60 seconds (was 20).
--
-- Autosave now sends a draft every 30–40 s, so the 20-second throttle no
-- longer skipped anything: every save also wrote a history row. With 60 s,
-- about every second save writes one, halving that cost under exam load.
--
-- Nothing is lost: the draft itself is saved on every autosave as before; a
-- skipped version's changes are carried by the next one (it compares with the
-- last recorded files), and the submitted files are always recorded as the
-- final version.
--
-- Safe to run more than once. Replaces one function; no table or row changes.
-- To go back, run this again with '20 seconds'.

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
