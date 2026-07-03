-- ============================================================================
-- Arther — Migration 0032: commit_generation writes brief/placeholder refs
-- Closes the phase-2 audit's §3 atomicity gap: the 0018 RPC committed the
-- document + blocks + block_spec_references transactionally, but callers then
-- wrote block_brief_references and placeholder_brief_references AFTER the
-- transaction by aligning array indexes against a re-loaded tree — best-effort,
-- so a partial failure left committed documents silently missing the G7.2/G7.3
-- tracking spine. The refs now ride in `p_blocks` (per-block `brief_ref` /
-- `placeholder_ref` objects) and land in the SAME transaction (G2.6).
--
-- The function also now returns jsonb `{document_id, block_ids}` — the block
-- ids in insertion order — so callers that map per-block follow-ups (variant
-- scopes, merge-conflict versions) stop re-deriving ids from a tree reload.
-- Return type changes, so the 0018 function is dropped and recreated; the
-- EXECUTE grants are re-applied (drop discards them). Everything else —
-- idempotency guard, status checks, slug, zero-hallucination validation and
-- whole-commit rollback — is unchanged from 0018.
--
-- Depends on: 0018 (commit_generation), 0005 (reference tables).
-- ============================================================================

drop function public.commit_generation(uuid, text, jsonb);

create function public.commit_generation(
  p_run_id uuid,
  p_title  text,
  p_blocks jsonb
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_run         public.generation_runs%rowtype;
  v_ws          uuid;
  v_uid         uuid;
  v_document_id uuid;
  v_revision_id uuid;
  v_slug        text;
  v_block       jsonb;
  v_block_id    uuid;
  v_block_ids   uuid[] := array[]::uuid[];
  v_order       integer := 0;
  v_ref         jsonb;
  v_field       public.spec_fields%rowtype;
begin
  select * into v_run from public.generation_runs where id = p_run_id;
  if not found then
    raise exception 'generation run % not found', p_run_id;
  end if;
  if v_run.document_id is not null then
    raise exception 'generation run % is already committed', p_run_id;
  end if;
  if v_run.status not in ('queued', 'running', 'partial') then
    raise exception 'generation run % is % and cannot be committed', p_run_id, v_run.status;
  end if;
  v_ws  := v_run.workspace_id;
  v_uid := v_run.requested_by;

  -- Per-product-unique slug from the title plus a short suffix.
  v_slug := nullif(trim(both '-' from regexp_replace(lower(coalesce(p_title, '')), '[^a-z0-9]+', '-', 'g')), '');
  v_slug := coalesce(left(v_slug, 60), 'document') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6);

  insert into public.documents
    (workspace_id, product_id, document_type_id, brand_profile_id, title, slug,
     owner_id, created_by, updated_by)
  values
    (v_ws, v_run.product_id, v_run.document_type_id, v_run.brand_profile_id,
     coalesce(nullif(trim(p_title), ''), 'Untitled document'), v_slug,
     v_uid, v_uid, v_uid)
  returning id into v_document_id;

  insert into public.document_revisions
    (workspace_id, document_id, revision_number, state, created_by)
  values
    (v_ws, v_document_id, 1, 'draft', v_uid)
  returning id into v_revision_id;

  update public.documents set current_revision_id = v_revision_id where id = v_document_id;

  -- Insert the block tree in array order; resolve + write spec references, and
  -- write the brief/placeholder references in the same transaction (G7.2/G7.3).
  for v_block in select value from jsonb_array_elements(coalesce(p_blocks, '[]'::jsonb))
  loop
    insert into public.blocks
      (workspace_id, document_id, revision_id, type, display_order, source,
       content, degradation, text_content, created_by)
    values
      (v_ws, v_document_id, v_revision_id,
       v_block->>'type', v_order,
       coalesce(v_block->>'source', 'manual'),
       coalesce(v_block->'content', '{}'::jsonb),
       coalesce(v_block->'degradation', '{}'::jsonb),
       v_block->>'text_content',
       v_uid)
    returning id into v_block_id;
    v_order := v_order + 1;
    v_block_ids := v_block_ids || v_block_id;

    for v_ref in select value from jsonb_array_elements(coalesce(v_block->'spec_refs', '[]'::jsonb))
    loop
      select * into v_field from public.spec_fields
        where id = (v_ref->>'field_id')::uuid and workspace_id = v_ws;
      if not found then
        raise exception 'generated block references field % not in this workspace (zero-hallucination)', v_ref->>'field_id';
      end if;
      if v_field.current_version_id is null then
        raise exception 'generated block references field % which has no value', v_ref->>'field_id';
      end if;
      insert into public.block_spec_references
        (workspace_id, block_id, document_id, field_id, field_version_id, reference_type)
      values
        (v_ws, v_block_id, v_document_id, v_field.id, v_field.current_version_id, 'generated');
    end loop;

    -- G7.3 — the brief fragment this block's narrative drew from, with the
    -- fragment's content snapshot pinned for the light-staleness compare.
    if jsonb_typeof(v_block->'brief_ref') = 'object' then
      insert into public.block_brief_references
        (workspace_id, block_id, document_id, brief_id, fragment_key, content_snapshot)
      values
        (v_ws, v_block_id, v_document_id,
         (v_block->'brief_ref'->>'brief_id')::uuid,
         v_block->'brief_ref'->>'fragment_key',
         v_block->'brief_ref'->>'content_snapshot');
    end if;

    -- G2.7 — a placeholder standing in for a required-but-empty brief fragment;
    -- filling the fragment finds this row to offer the one-click regenerate (G7.2).
    if jsonb_typeof(v_block->'placeholder_ref') = 'object' then
      insert into public.placeholder_brief_references
        (workspace_id, block_id, document_id, entity_type, entity_id, fragment_key, section_name)
      values
        (v_ws, v_block_id, v_document_id,
         v_block->'placeholder_ref'->>'entity_type',
         (v_block->'placeholder_ref'->>'entity_id')::uuid,
         v_block->'placeholder_ref'->>'fragment_key',
         v_block->'placeholder_ref'->>'section_name');
    end if;
  end loop;

  update public.generation_runs
     set status = 'succeeded', document_id = v_document_id, completed_at = now()
   where id = p_run_id;

  return jsonb_build_object('document_id', v_document_id, 'block_ids', to_jsonb(v_block_ids));
end;
$$;

comment on function public.commit_generation(uuid, text, jsonb) is
  'G2.6/G2.5: atomically commits a generation run into a Draft document (document + revision + block tree + spec/brief/placeholder references, spec refs resolved to current field versions); rejects references to unknown/valueless fields (invariant 6). Returns {document_id, block_ids} in insertion order. Service-role only.';

revoke all on function public.commit_generation(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.commit_generation(uuid, text, jsonb) to service_role;
