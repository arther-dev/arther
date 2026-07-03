-- ============================================================================
-- Arther — Migration 0034: generation tables join the Realtime publication
-- G1.4 closes the generation-progress Realtime gap: the run-status surface
-- (RunStatus.tsx) had only a 2s poll. The browser now subscribes to
-- postgres_changes on generation_runs / generation_run_sections (filtered to
-- one run id) purely as a WAKE SIGNAL — every re-read still goes through the
-- RLS-scoped server action; no socket payload is trusted or rendered.
--
-- postgres_changes only fires for tables in the `supabase_realtime`
-- publication. Guarded in a DO block so the migration is idempotent AND a
-- no-op where the publication doesn't exist — the dockerized test Postgres
-- (scripts/db-up.sh) has no Realtime stack; `supabase_realtime` is created by
-- the hosted platform.
--
-- Row visibility: Realtime enforces RLS for postgres_changes, and both tables
-- already carry member-read policies from 0005 — `generation_runs_read` and
-- `grs_read`, both `using (private.is_workspace_member(workspace_id))` —
-- whose comment ("the editor UI + Realtime subscribe here") anticipated
-- exactly this subscriber. No new policies needed; non-members receive
-- nothing over the socket.
--
-- Depends on: 0005 (generation_runs / generation_run_sections + RLS).
-- ============================================================================

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'generation_runs'
    ) then
      alter publication supabase_realtime add table public.generation_runs;
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'generation_run_sections'
    ) then
      alter publication supabase_realtime add table public.generation_run_sections;
    end if;
  end if;
end
$$;
