-- One-off: assign "JU- HackerRank Bi weekly 4" to the 34 students on the JU
-- email list, 7 Dec 2026, 11:15 AM - 12:45 PM IST, Safe Exam Browser config
-- "Dsa-301-contest rgib", attendance taken DURING the exam (invigilator on).
--
-- Run once in the Supabase SQL editor. Safe to re-run.
-- DATA SAFETY: only INSERTs missing assignments and UPDATEs times / SEB /
-- attendance of existing ones in place. Nothing is deleted; no draft,
-- submission, grade or attendance row is touched.
-- It stops with an error (changing nothing) if the project or SEB config
-- cannot be matched to exactly one row, or if
-- migration_attendance_during.sql has not been run yet.

do $$
declare
  v_project uuid;
  v_seb uuid;
  v_start timestamptz := timestamptz '2026-12-07 11:15:00+05:30';
  v_end   timestamptz := timestamptz '2026-12-07 12:45:00+05:30';
  v_emails text[] := array[
    'neev.rambhia20may2008@gmail.com','singhyadavrahul064@gmail.com','rochnasharma15@gmail.com',
    'pratisthakeshri@gmail.com','abhishekhiware372@gmail.com','kaushaldhaked007@gmail.com',
    'manthanbonde6@gmail.com','rjiya9282@gmail.com','simran.connects196@gmail.com',
    'deniyaldkbunker@gmail.com','lakshayishank20@gmail.com','c.lalit.8401@gmail.com',
    'divyanshu.jha1807@gmail.com','sankalpsingh2807@gmail.com','rahul.r.odh8010@gmail.com',
    'baranwalgargi29@gmail.com','niikumari956@gmail.com','upadhyaymohit2007777@gmail.com',
    'chandrasekharswain350@gmail.com','vaibhavstudentaiuniversity@gmail.com','prakalp.6996@gmail.com',
    'ujjallaishram08@gmail.com','arksomaya114196@gmail.com','thememergp@gmail.com',
    'pushkar754140@gmail.com','dipanshu09032008@gmail.com','tanmaygupta337@gmail.com',
    'viv90064@gmail.com','anshu43623@gmail.com','yashasvi.msot@gmail.com',
    'himanshukr1720@gmail.com','sy09896@gmail.com','armanattrey@gmail.com',
    'aryanyadav627518@gmail.com'
  ];
  v_n int;
  v_updated int;
  v_inserted int;
begin
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'assignments'
                   and column_name = 'attendance_during') then
    raise exception 'Run supabase/migration_attendance_during.sql first.';
  end if;

  select count(*) into v_n from public.projects
   where title ilike '%JU%' and title ilike '%HackerRank%' and title ilike '%bi%weekly%4%';
  if v_n <> 1 then
    raise exception 'Expected exactly 1 matching project, found % (check the title)', v_n;
  end if;
  select id into v_project from public.projects
   where title ilike '%JU%' and title ilike '%HackerRank%' and title ilike '%bi%weekly%4%';

  select count(*) into v_n from public.seb_configs
   where name ilike '%dsa-301-contest%' and name ilike '%rgib%';
  if v_n <> 1 then
    raise exception 'Expected exactly 1 matching SEB config, found % (check the name)', v_n;
  end if;
  select id into v_seb from public.seb_configs
   where name ilike '%dsa-301-contest%' and name ilike '%rgib%';

  update public.assignments
     set starts_at = v_start, ends_at = v_end, seb_config_id = v_seb,
         require_admission = true, attendance_during = true
   where project_id = v_project and is_public = false
     and lower(assignee_email) = any (v_emails);
  get diagnostics v_updated = row_count;

  insert into public.assignments
         (project_id, assignee_email, is_public, starts_at, ends_at,
          seb_config_id, require_admission, attendance_during)
  select v_project, e, false, v_start, v_end, v_seb, true, true
    from unnest(v_emails) as e
   where not exists (select 1 from public.assignments a
                      where a.project_id = v_project and a.is_public = false
                        and lower(a.assignee_email) = e);
  get diagnostics v_inserted = row_count;

  raise notice 'Done: % existing updated, % newly assigned.', v_updated, v_inserted;
end $$;
