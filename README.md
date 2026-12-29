# Web Eval

A VS Code-style evaluation platform for HTML / CSS / JavaScript assignments.
Admins create projects (problem statement + asset library + starter files),
assign them to students by email with a time window, and view submissions.
Students write code in a Monaco (VS Code) editor and see a live rendered
preview before submitting. Backend is Supabase (Auth + Postgres + Storage).

## 1. Supabase setup

1. Create a free project at <https://supabase.com>.
2. Open **SQL Editor** → paste the contents of `supabase/schema.sql` → **Run**.
   This creates tables, Row Level Security policies, the `project-assets`
   Storage bucket, and a trigger that auto-creates a profile row on sign-up.
3. In **Authentication → Providers**, keep **Email** enabled. For local
   development disable *Confirm email* so you can sign in instantly.
4. Copy your **Project URL** and **anon key** from Project Settings → API.

## 2. Local run

```bash
cp .env.example .env     # paste your URL + anon key
npm install
npm run dev              # http://localhost:5173
```

## 3. Promote yourself to admin

1. Sign up at `/login` with any email + password.
2. In Supabase SQL Editor:

   ```sql
   update public.profiles set role = 'admin' where email = 'you@example.com';
   ```

3. Reload. You'll see an **Admin** link in the header.

## 4. Workflow

**Admin** (`/admin`):

- **Projects** — create a project with a title and problem statement.
- **Exams with sets** — **New exam with sets** (on the Projects page) makes one
  exam with Sets A, B, C… and the same number of questions in each. The exam's
  page adds, orders, copies and removes sets and questions; a question can be an
  HTML, React or quiz one. A question is still a row in `projects`, with its
  place in `exam_id`, `exam_set` and `question_no`, so grading, attendance and
  backups work as for a single project.
- **Project edit** — tweak starter files (`index.html`, `styles.css`,
  `script.js`, or any extra file you add) in an embedded Monaco editor, and
  upload asset library files (images, fonts, JSON). Students reference them
  by filename, e.g. `<img src="logo.png">`.
- **Assigned tests** — one card per project and day, newest first. **Assign a
  test** asks what, who (emails, campus + batch, or everyone), when and under
  which exam rules. A card changes times and rules in place, adds students,
  shows or hides marks, and removes the test (students' work goes with it, so
  the page says how much there is and asks for the word DELETE). For an exam
  with sets, enter the students of each set, or give one list (or campus +
  batch) and the sets are shared out evenly. A student has one set of an exam.
- **Submissions** — grouped by test, newest first. Open one for the code, a
  live preview and the marks. **Grade** covers everyone without a grade;
  **Regrade all** grades everyone again and can put the old grades back until
  the browser tab is closed. Grading goes on while you use other admin pages.
  An exam with sets shows one line per student with the marks of Q1, Q2, … and
  the total; **Mark list** exports the same.
- A question's page has **Try as a student**: exactly what students get, with
  unsaved changes, and nothing is stored.
- **Students** — find a student and set a temporary password (no email
  needed). It is shown once; at the next sign-in they choose their own. Admins
  and placement-portal staff are refused. Needs the edge function
  `reset-student-password`.

**Student** (`/`):

- See a list of your assignments with their open/close times.
- Click **Open** during the window → the question on the left, the code on
  the right with a tab per file (HTML, CSS, JS) and the output with its console
  below. **Run** (Ctrl + Enter) at the top runs the code, **Submit** hands it in. Work is auto-saved to `localStorage` as you type.
- An exam with several questions is one entry ("JU End Sem · Set D"): the
  questions are tabs, with one clock, one start and one **Submit** for all.
- **Exams** (open for 12 hours or less, or with attendance, camera or Safe Exam
  Browser, or outside the "Assignments" category; see `isExamTest`) run in full
  screen. Outside it the exam is covered and
  nothing can be typed while the clock goes on; each time is recorded under
  Exam activity. Safe Exam Browser locks the screen itself, so the rule does not
  apply there. Never use `alert`, `confirm` or `prompt` on the exam page: they
  close full screen (use `src/components/ask.tsx`).
- A student can only submit while `now BETWEEN starts_at AND ends_at`,
  enforced in Postgres by RLS (not just the UI).

## 5. Free-tier capacity (150 concurrent submits)

A submission is a few KB of JSON. The Supabase free tier gives:

- Postgres 500 MB — a submission at ~20 KB means ~25,000 submissions fit.
- API: unlimited req/s to the hosted REST API (behind PgBouncer).
  150 inserts arriving at once is well within normal headroom.
- Storage: 1 GB files + 5 GB bandwidth/month — plenty for an asset library
  of logos / product shots unless you upload large videos.
- Auth: 50,000 MAU — far beyond a classroom-size cohort.

The only free-tier limit worth watching if you grow: **200 concurrent
realtime connections**. This app does not use realtime, so it does not
apply.

## 6. Security notes

- RLS enforces: students can only read projects/assets they're assigned to;
  they can only insert a submission for *their own* assignment, during the
  valid time window; only admins can read all submissions.
- Marks can be read by a student only after faculty release them, and students
  cannot change their profile (exams are assigned by email).
- When an admin opens a submission, the student's code runs in an iframe
  **without** `allow-same-origin`, so it cannot read the admin's login. Never
  add `allow-same-origin` to `REVIEW_SANDBOX` (`src/lib/previewIsolation.ts`).
  A student's own preview has it, because exam tasks use `localStorage` and
  `prompt()`; it only ever runs that student's own code.
- Turn on **Confirm email** (Authentication → Providers → Email) in production.
  Without it anyone can sign up with someone else's email and get the exams
  assigned to that address. Real use also needs custom SMTP.
- **Two-factor login** for admins: Admin → System → *Set up*. From then on the
  database gives that account no admin rights without the code, so a stolen
  password opens nothing. Lost phone: in Supabase, Authentication → Users → the
  user → remove the MFA factor. Adding a second phone avoids that. (TOTP must be
  on under Authentication → Multi-Factor; it is by default.) Students don't get
  it, because phones are not allowed in exams.
- **Feature switches** (Admin → System) turn AI grading, camera proctoring, new
  accounts or error reports off for everyone in one click. The server checks
  them. The camera switch applies when a student opens or reloads an exam.
- **Error reports** (Admin → System) list what broke in people's browsers. They
  hold no name, email, id or student work, and are deleted after 60 days.
- The Gemini key is only a Supabase function secret (`GEMINI_API_KEY`). Nothing
  secret goes in a `VITE_` variable: those are readable in the browser.
- **Failed grading** (Admin → System): every AI grading is written down before it
  starts and removed when it succeeds. What fails, or is cut off when a server
  stops, waits there with its reason and a *Try again* button.
- Light and dark: the switch in the top bar (`src/lib/theme.ts`), kept on the device; dark until
  someone chooses. All colours of both are at the top of `src/index.css`.
- Only the site's own scripts run (Content-Security-Policy). A student's page runs
  inside `public/preview.html`, which has looser rules of its own.
- The database refuses work over 5 MB, and project files over 25 MB or of a type
  not listed in `src/lib/uploads.ts`.
- Logins use a token in a header, not a cookie, so another site can't act in a
  student's name (CSRF). Keep **refresh token rotation** on in Supabase →
  Authentication → Sessions. Password-reset links work once.
- The `grade-submission` function limits calls per person, stops calling Gemini
  for a minute after five failures in a row, and logs one JSON line per event
  with a `request_id` (also in the `x-request-id` response header) and no names,
  emails or answers.

## 7. Deploy

- Any static host (Vercel, Netlify, Cloudflare Pages). `npm run build`
  outputs `dist/`. The caching and security headers are in `vercel.json`; another
  host needs the same ones, with `/preview.html` as the exception it is there. Set the same two env vars in the host.
- After a deploy: `npm run health -- https://your-site.example` checks the page,
  its script, the caching and the security headers. GitHub runs it after every
  production deployment. If it fails, use **Instant Rollback** in Vercel.
- Existing databases: run new `supabase/migration_*.sql` files in the SQL
  Editor. The last three are `migration_security_hardening.sql`, then
  `migration_indexes_flags_errors_2fa.sql`, then
  `migration_3_limits_grading_queue_versions.sql`. Run them **before** deploying
  the site and the `grade-submission` function. Admin → System shows a warning if
  the site needs a newer one than the database has.
- A new migration: name it `migration_<next number>_<name>.sql`, end it by adding
  itself to `schema_migrations`, append the same SQL to `schema.sql`, and raise
  `DB_VERSION` in `src/lib/dbVersion.ts`. A test checks all four.
- `.github/workflows/watch.yml` checks the live site and its database every 15
  minutes, and GitHub emails when it fails. Vercel and Supabase restart their own
  servers, so there is none here to restart.
- **Phone alert**: install the free ntfy app, subscribe to a long random topic
  name, and save `https://ntfy.sh/<that name>` in GitHub → Settings → Secrets and
  variables → Actions as `ALERT_URL`. The phone then rings when the site check
  fails. Anyone who knows the name can read the alerts, so keep it random; they
  hold no student data.
- New outside service in the site (a script, a font, an API)? Add its address to
  the Content-Security-Policy in `vercel.json`, or the browser blocks it. Blocked
  things are listed in Admin → System.
- Dependabot opens weekly pull requests with library updates, and CI tests them.

### Staging

Try changes on a second, free Supabase project instead of the live one:

1. Create the project, then `cp .env.staging.example .env.staging` and fill it in.
2. `npm run db:apply:staging`, then `npm run db:seed:staging` for practice data.
3. `npm run dev:staging`. An orange STAGING label shows at the top.
4. In Vercel → Settings → Environment Variables, give **Preview** the same three
   `VITE_` values. Every pull request then gets a preview that uses staging.

**How many students can it take?** `npm run load:staging` lets up to 800 practice
students open, save and submit together, in four rounds of about 13 seconds, and
prints how fast the answers came. Never run it during an exam week on a shared
plan, and use the same Supabase plan as the live project if the number matters.

These commands stop if `.env.staging` is missing or points at the live project.
Plain `npm run dev` uses `.env`, which may be the live one.

## 8. Tests and backups

- `npm test` runs the access rules in `supabase/schema.sql` on a throwaway
  in-memory Postgres (roles, exam windows, uploads, marks), the grading function
  with a fake Gemini, and a backup restore. It never touches a real project.
- `npm run db:dump` writes a backup to `backups/` (never commit it: it holds
  student emails and password hashes). Run it before every migration.
