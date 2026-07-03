import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveDomainOwner } from '@arther/types';
import type {
  DocumentId,
  DomainOwnerResolution,
  OwnershipConfigEntry,
  ProductId,
  UserId,
  WorkspaceId,
} from '@arther/types';

/**
 * G6.3 — resolve the domain owner for each given field category in the context
 * of one document, via the four-step fallback (`@arther/types` resolveDomainOwner:
 * product override ▸ workspace category default ▸ document owner ▸ workspace
 * admin). Reads `domain_ownership_config` (member-readable), the document's
 * product + owner, and the workspace owner (final backstop) — all under RLS.
 *
 * The two-speed propagation (G6.2) and review-item creation (G6.4) call this to
 * set `section_review_items.assigned_to`; a `category → owner` map keyed by the
 * distinct categories of a document's stale references (G6.1) is exactly the
 * routing input they need.
 */
export interface ResolvedCategoryOwner extends DomainOwnerResolution {
  category: string;
}

export async function resolveDomainOwnersForDocument(
  client: SupabaseClient,
  documentId: DocumentId,
  categories: readonly string[],
): Promise<Map<string, ResolvedCategoryOwner>> {
  const result = new Map<string, ResolvedCategoryOwner>();
  const distinct = [...new Set(categories)];
  if (distinct.length === 0) return result;

  const { data: doc, error: docErr } = await client
    .from('documents')
    .select('workspace_id, product_id, owner_id')
    .eq('id', documentId)
    .single();
  if (docErr) throw new Error(`resolveDomainOwnersForDocument: ${docErr.message}`);

  const { data: ws, error: wsErr } = await client
    .from('workspaces')
    .select('owner_id')
    .eq('id', doc.workspace_id)
    .single();
  if (wsErr) throw new Error(`resolveDomainOwnersForDocument: ${wsErr.message}`);

  // Only the rows that can possibly match: a workspace default, or an override
  // for *this* document's product. Other products' overrides are irrelevant.
  const { data: configRows, error: cfgErr } = await client
    .from('domain_ownership_config')
    .select('field_category, product_id, owner_user_id')
    .eq('workspace_id', doc.workspace_id)
    .in('field_category', distinct)
    .or(`product_id.is.null,product_id.eq.${doc.product_id}`);
  if (cfgErr) throw new Error(`resolveDomainOwnersForDocument: ${cfgErr.message}`);

  const config: OwnershipConfigEntry[] = (configRows ?? []).map((r) => ({
    fieldCategory: r.field_category as string,
    productId: (r.product_id as string | null) ?? null,
    ownerUserId: r.owner_user_id as string,
  }));

  for (const category of distinct) {
    const resolution = resolveDomainOwner({
      category,
      productId: doc.product_id as string,
      documentOwnerId: (doc.owner_id as string | null) ?? null,
      workspaceOwnerId: (ws.owner_id as string | null) ?? null,
      config,
    });
    result.set(category, { category, ...resolution });
  }
  return result;
}

// --- G6.3 — the admin matrix (Settings → Domain ownership) ---------------------
//
// `domain_ownership_config` writes are owner/admin-gated by the 0006 `doc_write`
// RLS policy, so these run on the user-JWT client behind the app's
// authorizeAction('workspace.manage') preamble — no service role needed.

/** One configured (category, scope) → owner row, as the Settings matrix shows it. */
export interface DomainOwnershipRow {
  id: string;
  fieldCategory: string;
  /** null = the workspace-wide default for the category. */
  productId: string | null;
  ownerUserId: UserId;
  setBy: UserId | null;
  setAt: string;
}

export async function listDomainOwnership(
  client: SupabaseClient,
  workspaceId: WorkspaceId,
): Promise<DomainOwnershipRow[]> {
  const { data, error } = await client
    .from('domain_ownership_config')
    .select('id, field_category, product_id, owner_user_id, set_by, set_at')
    .eq('workspace_id', workspaceId)
    .order('field_category')
    .order('product_id', { nullsFirst: true });
  if (error) throw new Error(`listDomainOwnership: ${error.message}`);
  return (data ?? []).map((r) => ({
    id: r.id as string,
    fieldCategory: r.field_category as string,
    productId: (r.product_id as string | null) ?? null,
    ownerUserId: r.owner_user_id as UserId,
    setBy: (r.set_by as UserId | null) ?? null,
    setAt: r.set_at as string,
  }));
}

/** The scope filter matching the 0006 partial-unique indexes. */
function scopeQuery(
  client: SupabaseClient,
  workspaceId: WorkspaceId,
  fieldCategory: string,
  productId: ProductId | null,
) {
  let query = client
    .from('domain_ownership_config')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('field_category', fieldCategory);
  query = productId === null ? query.is('product_id', null) : query.eq('product_id', productId);
  return query;
}

/**
 * Set (or replace) the owner for a category at workspace-default scope
 * (`productId` null) or product-override scope. Owners are singular per scope
 * (spec §3.4) — the 0006 partial-unique indexes enforce it, so this is an
 * update-else-insert on the matching scope row (PostgREST upsert can't target
 * partial indexes).
 */
export async function setDomainOwner(
  client: SupabaseClient,
  input: {
    workspaceId: WorkspaceId;
    fieldCategory: string;
    productId?: ProductId | null;
    ownerUserId: UserId;
    setBy: UserId;
  },
): Promise<void> {
  const productId = input.productId ?? null;
  const { data: existing, error: findErr } = await scopeQuery(
    client,
    input.workspaceId,
    input.fieldCategory,
    productId,
  ).maybeSingle();
  if (findErr) throw new Error(`setDomainOwner: ${findErr.message}`);

  if (existing) {
    const { error } = await client
      .from('domain_ownership_config')
      .update({ owner_user_id: input.ownerUserId, set_by: input.setBy, set_at: new Date().toISOString() })
      .eq('id', existing.id as string);
    if (error) throw new Error(`setDomainOwner: ${error.message}`);
    return;
  }
  const { error } = await client.from('domain_ownership_config').insert({
    workspace_id: input.workspaceId,
    field_category: input.fieldCategory,
    product_id: productId,
    owner_user_id: input.ownerUserId,
    set_by: input.setBy,
  });
  if (error) throw new Error(`setDomainOwner: ${error.message}`);
}

/**
 * Clear a scope's owner. Clearing a product override reverts the product to the
 * workspace default; clearing the default reverts routing to the document-owner
 * fallback (spec §3.4 — the config is entirely optional).
 */
export async function clearDomainOwner(
  client: SupabaseClient,
  input: { workspaceId: WorkspaceId; fieldCategory: string; productId?: ProductId | null },
): Promise<void> {
  let query = client
    .from('domain_ownership_config')
    .delete()
    .eq('workspace_id', input.workspaceId)
    .eq('field_category', input.fieldCategory);
  const productId = input.productId ?? null;
  query = productId === null ? query.is('product_id', null) : query.eq('product_id', productId);
  const { error } = await query;
  if (error) throw new Error(`clearDomainOwner: ${error.message}`);
}
