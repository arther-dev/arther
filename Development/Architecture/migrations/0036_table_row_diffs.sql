-- ============================================================================
-- Arther — Migration 0036: row-level table diffs in field version history
-- Closes the Phase-1 audit gap #5 (F5.5): every field version stored a
-- whole-value {before, after} blob — useless for telling which rows of a
-- 40-row derating table changed. The app now computes a row-level diff
-- (tableRowDiff in @arther/types, rows keyed by their stable row id) and
-- passes it as p_diff; it lands under the diff's `rows` key.
--
-- Adding a defaulted parameter via CREATE OR REPLACE would create a second
-- overload (and make 3-arg calls ambiguous), so — as 0032 did for a signature
-- change — the 0012 function is dropped and recreated. Legacy 3-arg callers
-- (the 0015 import-commit RPC, any PostgREST caller not sending p_diff) still
-- resolve to this function through the parameter default. 0012 relied on the
-- default EXECUTE grant (security invoker, RLS-gated), so no grants to
-- re-apply after the drop.
--
-- Depends on: 0012 (update_spec_field_value), 0003 (field_versions).
-- ============================================================================

drop function public.update_spec_field_value(uuid, jsonb, text);

create function public.update_spec_field_value(
  p_field_id uuid,
  p_value    jsonb,
  p_note     text  default null,
  p_diff     jsonb default null
)
returns uuid
language plpgsql
-- security invoker (default): the caller's RLS governs both writes below.
set search_path = public
as $$
declare
  v_field      public.spec_fields%rowtype;
  v_version_id uuid;
  v_diff       jsonb;
begin
  select * into v_field from public.spec_fields where id = p_field_id;
  if not found then
    raise exception 'spec field % not found or not accessible', p_field_id;
  end if;
  if v_field.archived_at is not null then
    raise exception 'spec field % is archived; unarchive it before editing', p_field_id;
  end if;

  -- Structured before/after diff for every type. Table fields additionally
  -- carry the app-computed row-level diff (F5.5) under `rows` when the caller
  -- provides one; the RPC stores it verbatim — it does not compute diffs.
  v_diff := jsonb_build_object('before', v_field.value, 'after', p_value);
  if p_diff is not null then
    v_diff := v_diff || jsonb_build_object('rows', p_diff);
  end if;

  -- Versions are append-only (no-update trigger): note goes in at insert.
  insert into public.field_versions (workspace_id, field_id, value, diff, changed_by, note)
  values (v_field.workspace_id, p_field_id, p_value, v_diff, auth.uid(), p_note)
  returning id into v_version_id;

  update public.spec_fields
     set value = p_value,
         current_version_id = v_version_id,
         updated_by = auth.uid()
   where id = p_field_id;

  return v_version_id;
end;
$$;

comment on function public.update_spec_field_value(uuid, jsonb, text, jsonb) is
  'F5.5: atomic field-value update — appends the field_versions row (whole-value before/after diff, plus the app-computed row-level table diff under `rows` when p_diff is given), moves current_version_id, and updates the working value in one transaction. Security invoker: the caller''s RLS applies.';
