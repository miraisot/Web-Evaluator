-- Practice data for a STAGING project: no real people. Run with
--   npm run db:seed:staging
-- (it refuses to run on the live project). Safe to run again: it also moves
-- the practice exam's window forward to the next seven days.
insert into public.student_roster (email, name, uid, campus, batch) values
  ('student1@example.com', 'Test Student One',   'TEST001', 'Hi-Tech', '2026'),
  ('student2@example.com', 'Test Student Two',   'TEST002', 'RGIB',    '2026'),
  ('student3@example.com', 'Test Student Three', 'TEST003', 'JU',      '2025')
on conflict (email) do nothing;

insert into public.projects (id, title, description, category) values
  ('00000000-0000-4000-8000-000000000001', 'Practice: profile card', E'Build a **profile card** with a photo, a name and a button.', 'Assignments'),
  ('00000000-0000-4000-8000-000000000002', 'Practice: to-do list',   E'Build a to-do list that keeps its items after a reload.',     'Bi-Weekly')
on conflict (id) do nothing;

insert into public.assignments (id, project_id, is_public, starts_at, ends_at) values
  ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000001', true,  now() - interval '1 hour', now() + interval '7 days')
on conflict (id) do update set starts_at = excluded.starts_at, ends_at = excluded.ends_at;
insert into public.assignments (id, project_id, assignee_email, starts_at, ends_at) values
  ('00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000002', 'student1@example.com', now() - interval '1 hour', now() + interval '7 days')
on conflict (id) do update set starts_at = excluded.starts_at, ends_at = excluded.ends_at;
