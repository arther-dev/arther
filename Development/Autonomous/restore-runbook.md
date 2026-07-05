# Database restore runbook — F8.4

How to restore a Supabase backup of Arther's database, and how to run the periodic
restore **drill** ("restore succeeds in a scratch project" — the F8.4 acceptance).
Companion to [rollback.md](./rollback.md), which covers *code* rollback; this covers
*data*. Owner-run: restores need dashboard access and touch production credentials.

## Principles

1. **Never restore in place.** A restore always lands in a **scratch Supabase project**
   first. Only after the scratch copy is verified do you decide what to do about prod
   (usually: copy specific rows back, or promote the scratch project by re-pointing env
   vars — see "Re-pointing" below). An in-place restore destroys the very forensic state
   you may still need, and PITR-less in-place restores are irreversible.
2. **The scratch project is disposable.** Same region as prod if possible
   (prod: `uobovmuggodidiqrsqss`, us-west-1; dev: `ncarijtpzriupskfriot`, us-west-2 —
   refs from [PROVISIONING.md](../../PROVISIONING.md)). Delete it when the drill/restore
   is done so it doesn't accrue cost or become a stale copy of customer data.
3. **DB backups do not include Storage objects.** The `spec-imports` (private, the import
   audit trail) and `workspace-logos` (public) buckets are object storage, not Postgres —
   a database restore brings back the *metadata rows*, not the files. Treat uploaded
   files as best-effort recoverable (Supabase Storage has its own durability; there is no
   app-side second copy today).

## What protects us, and the data-loss window

| Mechanism | Status | Data-loss window (RPO) |
|---|---|---|
| Daily scheduled backups | **Active** (Supabase Pro; retained per plan) | up to **24 hours** — everything since the last nightly backup is gone |
| Point-in-Time Recovery (PITR) | **Deferred** — owner decision 2026-06-27, see [PROVISIONING.md §7](../../PROVISIONING.md) | minutes — WAL archiving allows restoring to a chosen moment |
| Migrations in git | Always | schema is never lost (`supabase/migrations/` is canonical), only data |

**Before the first real customer / real data import, enable PITR on prod**
(dashboard: Database → Backups on the prod project — the same place PROVISIONING §7
points at). Until then, accept-and-know: a bad day loses up to a day of data.

## Path A — restore a scheduled backup into a scratch project

This is the only path available while PITR is off, and it is also the drill.

1. **Create the scratch project** in the Supabase dashboard (same org, name it so it
   can't be mistaken for prod, e.g. `arther-restore-drill-YYYYMMDD`; same region as the
   source project). Pick a throwaway strong DB password; you'll need it for `psql`.
2. **Get the backup.** On the *source* project, go to Database → Backups and download
   the scheduled backup you want (Pro-plan backups are downloadable dump files). The
   dashboard's own "Restore" button restores **in place** — do not use it; download
   instead. Supabase's current procedure for restoring a downloaded backup into another
   project is documented at <https://supabase.com/docs/guides/platform/backups> — follow
   that page if the steps below drift.
3. **Load the dump into the scratch project** with `psql` against the scratch project's
   connection string (Project Settings → Database → connection string). The dump is a
   full-cluster logical dump: expect (and ignore) "already exists" errors for
   Supabase-managed schemas/roles (`auth`, `storage`, `extensions` objects pre-exist in
   every fresh project); what must load cleanly is the `public` schema — all tables,
   RLS policies, triggers, and RPCs — plus the `auth.users` / `auth.identities` rows.
4. **Sanity-check the schema.** The scratch project should show the same migration
   surface as the source (60+ tables, RLS enabled on all of them). Quick probes in the
   SQL editor:
   - `select count(*) from public.workspaces;` — expected tenant count.
   - `select count(*) from public.spec_fields;` and
     `select count(*) from public.field_versions;` — version chains came along.
   - `select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;` —
     must return **zero rows** (RLS on everything, the F1 invariant).
5. **Verification boot** — point an app at the scratch copy (next section).
6. **Record the drill** in the §10 session log (IMPLEMENTATION_PLAN.md): date, backup
   timestamp used, time-to-restore, and any step of this runbook that had drifted.
7. **Delete the scratch project.**

## Path B — PITR restore (once enabled; currently deferred)

When PITR is on (PROVISIONING §7), the dashboard's Database → Backups surface gains a
point-in-time picker. Same principles apply:

1. Prefer Supabase's restore-to-a-new-project flow if offered; otherwise pair PITR with
   Path A's scratch-project discipline (PITR's in-place restore is for the
   "prod is wrong *now* and the fix is rewinding it" emergency, and even then: pause
   writes first — disable the Vercel deployments or put the app in maintenance —
   because everything after the chosen timestamp is discarded).
2. Choose the restore point *just before* the incident (bad migration, destructive
   import, agent mishap). The Trigger.dev jobs and Vercel crons keep writing until
   stopped — factor them into the timestamp.
3. Verify with the same probes as Path A step 4, then the verification boot.

## Re-pointing env vars for a verification boot

The app's Supabase binding is exactly three server-side keys (the `phase1Cloud` tier in
`packages/config/src/env.ts`; validated at boot by the typed env loader):

- `SUPABASE_URL` — `https://<scratch-ref>.supabase.co`
- `SUPABASE_ANON_KEY` — scratch project's anon/publishable key (Project Settings → API keys)
- `SUPABASE_SERVICE_ROLE_KEY` — scratch project's service-role key

Plus, only if set in the environment you're re-pointing: the `NEXT_PUBLIC_SUPABASE_URL`
/ `NEXT_PUBLIC_SUPABASE_ANON_KEY` mirrors (Realtime progress, same values).

**For a drill, re-point locally — never prod's Vercel env:** edit local `.env` with the
three scratch values, `pnpm dev`, and verify:

- login works against restored `auth.users` (password hashes ride along in the dump;
  Google OAuth also works if the scratch project has the provider configured — for a
  drill, an email+password account is the low-friction check);
- the workspace list renders and a product's spec fields show values **and history**
  (version chain intact);
- a spec edit round-trips (RLS + RPCs functional, not just data present).

**For a real promotion** (scratch becomes the new prod), update the same three keys
everywhere they're provisioned (see PROVISIONING.md): Vercel `arther-app` (Preview +
Production), Vercel `arther-portal` (service key for the portal reader), and the
**Trigger.dev project env** (jobs run on Trigger.dev compute with their own copy). Env
changes take effect on the next deployment. Auth settings (Site URL, redirect allowlist,
Google OAuth client) and the Storage buckets + policies (`spec-imports`,
`workspace-logos`) are *project-level dashboard state, not in the DB dump* — recreate
them on the promoted project per PROVISIONING.md §F0.2 step 3 and the bucket notes.

## Drill checklist (F8.4 acceptance)

Run at least once before real data exists, then after any material schema epoch:

- [ ] Scratch project created (never in place)
- [ ] Latest scheduled backup downloaded and loaded via `psql`
- [ ] Schema probes pass (tables, RLS on 100% of `public`, version chains present)
- [ ] Local app boots against the scratch project; login + spec read/edit verified
- [ ] Time-to-restore noted; runbook drift corrected in this file
- [ ] Scratch project deleted
- [ ] §10 session log row appended

Open follow-up (owner): enable PITR on prod before first real customer data
(PROVISIONING §7) — it shrinks the loss window from a day to minutes and adds the
point-in-time picker to Path B.
