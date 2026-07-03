import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveDomainOwner } from '@arther/types';
import type {
  ComponentId,
  DocumentId,
  DomainOwnerResolution,
  OwnershipConfigEntry,
  ProductId,
  UserId,
  WorkspaceId,
} from '@arther/types';

/**
 * G6.3 — resolve the domain owner for each changed field's (category, owning
 * component) in the context of one document, via the four-step fallback
 * (`@arther/types` resolveDomainOwner: product override ▸ component default ▸
 * workspace category default ▸ document owner, with the workspace admin as the
 * final backstop). Reads `domain_ownership_config` (member-readable), the
 * document's product + owner, and the workspace owner — all under RLS.
 *
 * The two-speed propagation (G6.2) and review-item creation (G6.4) call this to
 * set `section_review_items.assigned_to`; a `(category, component) → owner` map
 * keyed by the distinct scopes of a document's stale references (G6.1) is
 * exactly the routing input they need.
 */
export interface ResolvedCategoryOwner extends DomainOwnerResolution {
  category: string;
  /** The changed field's owning component this resolution was made for (null = none). */
  componentId: string | null;
}

/** One (category, owning component) the caller wants an owner for. */
export interface OwnershipTarget {
  category: string;
  /** The changed field's `spec_fields.component_id` — null when not component-owned. */
  componentId?: string | null;
}

/** The map key `resolveDomainOwnersForDocument` returns results under. */
export function categoryOwnerKey(category: string, componentId?: string | null): string {
  return `${category}\u0000${componentId ?? ''}`;
}

export async function resolveDomainOwnersForDocument(
  client: SupabaseClient,
  documentId: DocumentId,
  targets: readonly OwnershipTarget[],
): Promise<Map<string, ResolvedCategoryOwner>> {
  const result = new Map<string, ResolvedCategoryOwner>();
  const distinct = new Map<string, { category: string; componentId: string | null }>();
  for (const t of targets) {
    const componentId = t.componentId ?? null;
    distinct.set(categoryOwnerKey(t.category, componentId), { category: t.category, componentId });
  }
  if (distinct.size === 0) return result;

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

  // Only the rows that can possibly match: a workspace default, an override for
  // *this* document's product, or a default for one of the changed fields'
  // owning components. Other products'/components' rows are irrelevant.
  const categories = [...new Set([...distinct.values()].map((t) => t.category))];
  const componentIds = [
    ...new Set(
      [...distinct.values()]
        .map((t) => t.componentId)
        .filter((c): c is string => c !== null),
    ),
  ];
  const scopeArms = [
    'and(product_id.is.null,component_id.is.null)',
    `product_id.eq.${doc.product_id}`,
  ];
  if (componentIds.length > 0) scopeArms.push(`component_id.in.(${componentIds.join(',')})`);
  const { data: configRows, error: cfgErr } = await client
    .from('domain_ownership_config')
    .select('field_category, product_id, component_id, owner_user_id')
    .eq('workspace_id', doc.workspace_id)
    .in('field_category', categories)
    .or(scopeArms.join(','));
  if (cfgErr) throw new Error(`resolveDomainOwnersForDocument: ${cfgErr.message}`);

  const config: OwnershipConfigEntry[] = (configRows ?? []).map((r) => ({
    fieldCategory: r.field_category as string,
    productId: (r.product_id as string | null) ?? null,
    componentId: (r.component_id as string | null) ?? null,
    ownerUserId: r.owner_user_id as string,
  }));

  for (const [key, { category, componentId }] of distinct) {
    const resolution = resolveDomainOwner({
      category,
      productId: doc.product_id as string,
      componentId,
      documentOwnerId: (doc.owner_id as string | null) ?? null,
      workspaceOwnerId: (ws.owner_id as string | null) ?? null,
      config,
    });
    result.set(key, { category, componentId, ...resolution });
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
  /** null = not product-scoped. */
  productId: string | null;
  /** null = not component-scoped; both null = the workspace-wide default. */
  componentId: string | null;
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
    .select('id, field_category, product_id, component_id, owner_user_id, set_by, set_at')
    .eq('workspace_id', workspaceId)
    .order('field_category')
    .order('product_id', { nullsFirst: true })
    .order('component_id', { nullsFirst: true });
  if (error) throw new Error(`listDomainOwnership: ${error.message}`);
  return (data ?? []).map((r) => ({
    id: r.id as string,
    fieldCategory: r.field_category as string,
    productId: (r.product_id as string | null) ?? null,
    componentId: (r.component_id as string | null) ?? null,
    ownerUserId: r.owner_user_id as UserId,
    setBy: (r.set_by as UserId | null) ?? null,
    setAt: r.set_at as string,
  }));
}

/** A scope is the workspace default, a product override, or a component default. */
interface OwnershipScope {
  productId: ProductId | null;
  componentId: ComponentId | null;
}

function toScope(input: { productId?: ProductId | null; componentId?: ComponentId | null }): OwnershipScope {
  const productId = input.productId ?? null;
  const componentId = input.componentId ?? null;
  if (productId !== null && componentId !== null) {
    throw new Error('domain-ownership: a scope is product OR component, not both');
  }
  return { productId, componentId };
}

/** The scope filter matching the 0006/0033 partial-unique index arms. */
function scopeQuery(
  client: SupabaseClient,
  workspaceId: WorkspaceId,
  fieldCategory: string,
  scope: OwnershipScope,
) {
  let query = client
    .from('domain_ownership_config')
    .select('id')
    .eq('workspace_id', workspaceId)
    .eq('field_category', fieldCategory);
  query =
    scope.productId === null ? query.is('product_id', null) : query.eq('product_id', scope.productId);
  query =
    scope.componentId === null
      ? query.is('component_id', null)
      : query.eq('component_id', scope.componentId);
  return query;
}

/**
 * Set (or replace) the owner for a category at workspace-default scope (neither
 * `productId` nor `componentId`), product-override scope, or component-default
 * scope. Owners are singular per scope (spec §3.4) — the 0006/0033
 * partial-unique indexes enforce it, so this is an update-else-insert on the
 * matching scope row (PostgREST upsert can't target partial indexes).
 */
export async function setDomainOwner(
  client: SupabaseClient,
  input: {
    workspaceId: WorkspaceId;
    fieldCategory: string;
    productId?: ProductId | null;
    componentId?: ComponentId | null;
    ownerUserId: UserId;
    setBy: UserId;
  },
): Promise<void> {
  const scope = toScope(input);
  const { data: existing, error: findErr } = await scopeQuery(
    client,
    input.workspaceId,
    input.fieldCategory,
    scope,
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
    product_id: scope.productId,
    component_id: scope.componentId,
    owner_user_id: input.ownerUserId,
    set_by: input.setBy,
  });
  if (error) throw new Error(`setDomainOwner: ${error.message}`);
}

/**
 * Clear a scope's owner. Clearing a product override or component default
 * reverts routing to the next ladder step; clearing the workspace default
 * reverts routing to the document-owner fallback (spec §3.4 — the config is
 * entirely optional).
 */
export async function clearDomainOwner(
  client: SupabaseClient,
  input: {
    workspaceId: WorkspaceId;
    fieldCategory: string;
    productId?: ProductId | null;
    componentId?: ComponentId | null;
  },
): Promise<void> {
  const scope = toScope(input);
  let query = client
    .from('domain_ownership_config')
    .delete()
    .eq('workspace_id', input.workspaceId)
    .eq('field_category', input.fieldCategory);
  query =
    scope.productId === null ? query.is('product_id', null) : query.eq('product_id', scope.productId);
  query =
    scope.componentId === null
      ? query.is('component_id', null)
      : query.eq('component_id', scope.componentId);
  const { error } = await query;
  if (error) throw new Error(`clearDomainOwner: ${error.message}`);
}
