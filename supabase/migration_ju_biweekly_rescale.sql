-- JU bi weekly 1/2/3 mark scheme (Correctness 15/20/20, Design/UI 1, Code Quality 1).
-- ALREADY APPLIED to the live data on 2026-12-14 (85 evaluations) via the admin session.
-- Kept for reference / re-running on a copy. Correctness is rescaled from /10;
-- Design / Code Quality were already on a 0-1 scale and are left as they are.
update public.evaluations e
set scores = jsonb_set(e.scores, '{correctness}',
      to_jsonb(round((coalesce((e.scores->>'correctness')::numeric,0) / 10 * x.cmax) * 2) / 2)),
    total = round((coalesce((e.scores->>'correctness')::numeric,0) / 10 * x.cmax) * 2) / 2
            + least(1, coalesce((e.scores->>'design')::numeric,0))
            + least(1, coalesce((e.scores->>'code_quality')::numeric,0)),
    max_total = x.cmax + 2
from (
  select s.id as submission_id,
         case p.title when 'JU bi weekly 1' then 15 else 20 end as cmax
  from public.submissions s
  join public.assignments a on a.id = s.assignment_id
  join public.projects p on p.id = a.project_id
  where p.title in ('JU bi weekly 1','JU bi weekly 2','JU bi weekly 3')
) x
where e.submission_id = x.submission_id and e.max_total = 30;
