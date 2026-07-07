-- ============================================================================
-- Arther — Migration 0038: One approval gate (phase-3 audit)
-- record_approval (0019) and override_approval (0020) each carried their own
-- copy of the AND-logic gate (count required roles, count approvals at the
-- current cycle, conditionally flip review → approved). Two SECURITY DEFINER
-- entry points advancing the same state machine from drifting copies is how a
-- future edit (a new counted action, a changed required-role rule) makes them
-- disagree — so the gate is extracted into one private helper and both
-- functions are redefined over it. Behaviour is unchanged. Depends on: 0019, 0020.
-- ============================================================================

-- The one AND-logic gate: if every REQUIRED role of the document type has an
-- approval (or owner_override) at the current cycle, advance review → approved
-- and report the resulting state. Plain (invoker) function: it is only ever
-- called from inside the two SECURITY DEFINER functions below, so it runs with
-- their definer rights — and is NOT client-callable (it performs an unguarded
-- state flip, so execute is revoked from every client role).
create or replace function public._advance_if_approval_gate_satisfied(
  p_revision_id uuid,
  p_doc_type    uuid,
  p_cycle       int,
  p_actor       uuid
) returns text
language plpgsql set search_path = public as $$
declare
  v_required int;
  v_approved int;
begin
  select count(*) into v_required
    from public.document_type_approval_roles r
    where r.document_type_id = p_doc_type and r.required;
  select count(distinct ar.role_id) into v_approved
    from public.approval_records ar
    join public.document_type_approval_roles r on r.id = ar.role_id
    where ar.revision_id = p_revision_id and ar.review_cycle = p_cycle
      and ar.action in ('approved', 'owner_override') and r.required;

  if v_required > 0 and v_approved >= v_required then
    update public.document_revisions
      set state = 'approved', updated_by = p_actor
      where id = p_revision_id and state = 'review';
    return 'approved';
  end if;

  return 'review';
end;
$$;

revoke all on function public._advance_if_approval_gate_satisfied(uuid, uuid, int, uuid)
  from public, anon, authenticated;

-- record_approval — unchanged semantics (see 0019); the gate now runs through
-- the shared helper.
create or replace function public.record_approval(
  p_revision_id uuid,
  p_role_id uuid,
  p_action text,
  p_reason text default null
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_ws       uuid;
  v_doc      uuid;
  v_state    text;
  v_cycle    int;
  v_doc_type uuid;
  v_owner    uuid;
begin
  if p_action not in ('approved', 'rejected') then
    raise exception 'Unknown approval action %', p_action;
  end if;

  select workspace_id, document_id, state, review_cycle
    into v_ws, v_doc, v_state, v_cycle
    from public.document_revisions where id = p_revision_id;
  if v_ws is null then
    raise exception 'Revision not found';
  end if;
  if v_state <> 'review' then
    raise exception 'This document is not in review';
  end if;
  if p_action = 'rejected' and (p_reason is null or btrim(p_reason) = '') then
    raise exception 'A reason is required to send a document back';
  end if;

  select document_type_id, owner_id into v_doc_type, v_owner from public.documents where id = v_doc;

  -- The document owner cannot review their own document (spec §2.4) — their path
  -- to advance a stuck review is the owner override (C1.5), not a self-approval.
  if v_owner is not null and v_owner = auth.uid() then
    raise exception 'The document owner cannot review their own document';
  end if;

  -- The role must belong to the document's Document Type.
  if not exists (
    select 1 from public.document_type_approval_roles r
    where r.id = p_role_id and r.document_type_id = v_doc_type
  ) then
    raise exception 'That approval role does not belong to this document';
  end if;

  -- Any member assigned to the role may approve for it (spec §4.1) — the caller
  -- must be one (self-authorization, since DEFINER bypasses RLS).
  if not exists (
    select 1 from public.approval_role_assignments a
    join public.workspace_members m on m.id = a.workspace_member_id
    where a.role_id = p_role_id and m.workspace_id = v_ws and m.user_id = auth.uid()
  ) then
    raise exception 'You are not an assigned approver for this role';
  end if;

  -- Append the immutable decision at the current cycle.
  insert into public.approval_records
    (workspace_id, revision_id, role_id, approver_id, action, reason, review_cycle)
  values (v_ws, p_revision_id, p_role_id, auth.uid(), p_action, nullif(btrim(p_reason), ''), v_cycle);

  if p_action = 'rejected' then
    -- One rejection returns immediately to Draft (spec §3.2); approvals reset
    -- when the next submit starts a fresh cycle.
    update public.document_revisions
      set state = 'draft', updated_by = auth.uid()
      where id = p_revision_id and state = 'review';
    return 'draft';
  end if;

  return public._advance_if_approval_gate_satisfied(p_revision_id, v_doc_type, v_cycle, auth.uid());
end;
$$;

-- override_approval — unchanged semantics (see 0020); the gate now runs through
-- the shared helper.
create or replace function public.override_approval(
  p_revision_id uuid,
  p_role_id uuid,
  p_reason text
) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_ws          uuid;
  v_doc         uuid;
  v_state       text;
  v_cycle       int;
  v_doc_type    uuid;
  v_owner       uuid;
  v_caller_role text;
  v_role_label  text;
begin
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'An override reason is required';
  end if;

  select workspace_id, document_id, state, review_cycle
    into v_ws, v_doc, v_state, v_cycle
    from public.document_revisions where id = p_revision_id;
  if v_ws is null then
    raise exception 'Revision not found';
  end if;
  if v_state <> 'review' then
    raise exception 'This document is not in review';
  end if;

  select document_type_id, owner_id into v_doc_type, v_owner
    from public.documents where id = v_doc;

  -- Only the document owner or a workspace admin/owner may override (spec §4.3).
  -- coalesce both arms to false so a non-member (NULL role) can never slip through
  -- a three-valued `NOT (… OR NULL)` — that is NULL, which plpgsql treats as false.
  select role into v_caller_role from public.workspace_members
    where workspace_id = v_ws and user_id = auth.uid();
  if not (coalesce(v_owner = auth.uid(), false) or coalesce(v_caller_role in ('owner', 'admin'), false)) then
    raise exception 'Only the document owner or a workspace admin can override approvals';
  end if;

  select role_label into v_role_label from public.document_type_approval_roles
    where id = p_role_id and document_type_id = v_doc_type;
  if v_role_label is null then
    raise exception 'That approval role does not belong to this document';
  end if;

  -- The immutable record carries the overridden role label + reason (spec §10.3).
  insert into public.approval_records
    (workspace_id, revision_id, role_id, approver_id, action, reason, override_on_behalf_of, review_cycle)
  values (v_ws, p_revision_id, p_role_id, auth.uid(), 'owner_override', btrim(p_reason), v_role_label, v_cycle);

  -- The override is a distinct, flagged audit entry (never a normal approval).
  insert into public.audit_log (workspace_id, actor_id, action, resource_type, resource_id, metadata)
  values (v_ws, auth.uid(), 'document.approval_overridden', 'document_revision', p_revision_id,
          jsonb_build_object('document_id', v_doc, 'role_id', p_role_id,
                             'role_label', v_role_label, 'reason', btrim(p_reason)));

  return public._advance_if_approval_gate_satisfied(p_revision_id, v_doc_type, v_cycle, auth.uid());
end;
$$;
