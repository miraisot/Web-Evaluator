-- Results release: faculty choose when students see their marks.
--
-- Safe to run on a live database:
--   * Additive only: one new column with a default. No existing row, value,
--     table or policy is changed or removed, and nothing is deleted.
--   * `add column ... default false` is a metadata-only change in Postgres 11+
--     (no table rewrite, no long lock).
--   * Row-level security is NOT changed. Students could already read their own
--     grades (policy evaluations_self_read); this flag only decides whether the
--     app shows them. New and existing assignments start hidden (false).
--   * Re-running is harmless (`if not exists`).
--
-- The app works before and after this runs: without the column every result
-- counts as "not released", and the admin Release button explains that this
-- file needs to be run.

alter table public.assignments
  add column if not exists results_released boolean not null default false;

-- Let the API see the new column straight away.
notify pgrst, 'reload schema';
