-- Faster row-level security: evaluate the signed-in user's helpers once per
-- query instead of once per row.
--
-- `is_admin()`, `current_email()` and `auth.uid()` depend only on who is
-- signed in, never on the row, so `(select is_admin())` returns exactly the
-- same value. Postgres then computes it once per query (an InitPlan) instead
-- of re-running it for every row it checks. Who can see or change what is
-- unchanged. Supabase recommends this pattern ("RLS performance" guide).
--
-- Measured before this change: an admin listing 1000 submissions with their
-- projects took ~3.7 s in the database (the API cancels at 8 s).
--
-- Only these three helpers are wrapped. Helpers that take the row's values,
-- such as seb_gate_ok(a.id, ...), exam_admission_ok(a.id, ...),
-- exam_admitted(a.id) and exam_session_ok(a.id), must run per row and are
-- left alone.
--
-- Rewrites every policy in schema public in place (ALTER POLICY keeps its
-- name, command and roles). Idempotent: already-wrapped calls are skipped,
-- so re-running changes nothing. Run it after any migration that recreates
-- policies (it is also the last block of schema.sql).

do $$
declare
  p record;
  v_using text;
  v_check text;
  v_sql text;
begin
  for p in
    select schemaname, tablename, policyname, qual, with_check
    from pg_policies
    where schemaname = 'public'
  loop
    v_using := p.qual;
    v_check := p.with_check;
    -- (?<!SELECT ) skips calls that are already wrapped: Postgres prints a
    -- wrapped call as "( SELECT is_admin() AS is_admin)".
    v_using := regexp_replace(v_using, '(?<!SELECT )(?<![\w.])is_admin\(\)', '(select public.is_admin())', 'g');
    v_using := regexp_replace(v_using, '(?<!SELECT )(?<![\w.])current_email\(\)', '(select public.current_email())', 'g');
    v_using := regexp_replace(v_using, '(?<!SELECT )auth\.uid\(\)', '(select auth.uid())', 'g');
    v_check := regexp_replace(v_check, '(?<!SELECT )(?<![\w.])is_admin\(\)', '(select public.is_admin())', 'g');
    v_check := regexp_replace(v_check, '(?<!SELECT )(?<![\w.])current_email\(\)', '(select public.current_email())', 'g');
    v_check := regexp_replace(v_check, '(?<!SELECT )auth\.uid\(\)', '(select auth.uid())', 'g');

    if v_using is distinct from p.qual or v_check is distinct from p.with_check then
      v_sql := format('alter policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
      if v_using is not null then v_sql := v_sql || format(' using (%s)', v_using); end if;
      if v_check is not null then v_sql := v_sql || format(' with check (%s)', v_check); end if;
      raise notice 'rls_initplan: %.%', p.tablename, p.policyname;
      execute v_sql;
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
