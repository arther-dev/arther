-- ============================================================================
-- Arther — Migration 0037: Portal read efficiency (phase-3 audit)
-- Snapshots are never deleted (0008 no-delete trigger), so "latest publication
-- per document" reads that scan the full history grow with every publish. This
-- migration gives the portal an O(documents) access path:
--   1. portal_latest_snapshots(p_workspace_id) — DISTINCT ON (document, variant)
--      over non-archived snapshots, pre-joined to the slugs/names the portal
--      listing/search/sitemap need. One row per publication line.
--   2. A partial index backing both the RPC and the per-document
--      order-by-published_at-desc serve reads.
--   3. magic_link_access_counts(p_document_id) — the owner UI's per-link access
--      tally as one aggregate row per link instead of transferring the whole
--      append-only access log.
-- Access-tier filtering stays in TS (isPublicAccess) so the public/gated
-- decision keeps a single implementation. Depends on: 0008, 0028.
-- ============================================================================

create index if not exists published_snapshots_latest_idx
  on public.published_snapshots (document_id, variant_id, published_at desc)
  where archived_at is null;

-- SECURITY INVOKER (the default): under the portal's service client this reads
-- everything (BYPASSRLS); under a member JWT the 0008 member-read RLS applies;
-- anon resolves nothing. DISTINCT ON treats variant_id NULLs as one group, so
-- the base line dedupes alongside each variant line.
create or replace function public.portal_latest_snapshots(p_workspace_id uuid default null)
returns table (
  id             uuid,
  workspace_id   uuid,
  workspace_slug text,
  document_id    uuid,
  document_slug  text,
  document_title text,
  product_id     uuid,
  product_name   text,
  variant_id     uuid,
  variant_slug   text,
  version        text,
  published_at   timestamptz,
  access_config  jsonb
)
language sql
stable
set search_path = public
as $$
  select distinct on (s.document_id, s.variant_id)
    s.id,
    s.workspace_id,
    w.slug,
    s.document_id,
    d.slug,
    d.title,
    s.product_id,
    p.name,
    s.variant_id,
    v.slug,
    s.version,
    s.published_at,
    s.access_config
  from public.published_snapshots s
  join public.workspaces w on w.id = s.workspace_id
  join public.documents d on d.id = s.document_id
  join public.products p on p.id = s.product_id
  left join public.product_variants v on v.id = s.variant_id
  where s.archived_at is null
    and d.archived_at is null
    and (p_workspace_id is null or s.workspace_id = p_workspace_id)
  order by s.document_id, s.variant_id, s.published_at desc;
$$;

-- C7.4 — the owner UI's access counts, aggregated in the database. SECURITY
-- INVOKER: runs under the member JWT, so the 0008 member-read RLS on
-- magic_link_access_logs is what the count sees.
create or replace function public.magic_link_access_counts(p_document_id uuid)
returns table (magic_link_id uuid, access_count bigint)
language sql
stable
set search_path = public
as $$
  select l.magic_link_id, count(*)::bigint
  from public.magic_link_access_logs l
  where l.document_id = p_document_id
    and l.magic_link_id is not null
  group by l.magic_link_id;
$$;
