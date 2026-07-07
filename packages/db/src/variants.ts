import type { SupabaseClient } from '@supabase/supabase-js';
import {
  applyTokenReplacements,
  formatFieldValue,
  isBlockVisibleForVariant,
  isVariantAffectedByFieldChange,
  resolveVariantSpec,
  slugifyVariantName,
  type DeltaType,
  type DocumentId,
  type FieldType,
  type FieldValue,
  type ProductId,
  type ResolvedSpecEntry,
  type SpecFieldResolution,
  type SpecTokenReplacement,
  type BlockContent,
  type UserId,
  type VariantDeltaForResolution,
  type VariantDeltaId,
  type VariantDeltaInput,
  type VariantId,
  type VariantResolutionWarning,
  type WorkspaceId,
} from '@arther/types';
import { loadBlockVariantScopes, type BlockVariantScopeRow } from './block-variant-scopes';
import { loadGenerationFields } from './generation-context';
import { listUnits } from './spec';
import { listStaleReferencesForDocument } from './staleness';

/**
 * V.1 — the variant delta repository (Product Variants §3.2). Variants and their
 * deltas are member-read / editor-write (0010 RLS). A variant stores only a name +
 * an ordered delta list; its resolved spec is computed at query time (V.2), never
 * materialised. Thin typed calls over the user-JWT client (RLS active).
 */

export interface ProductVariantRow {
  id: VariantId;
  productId: ProductId;
  name: string;
  slug: string;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface VariantDeltaRow {
  id: VariantDeltaId;
  variantId: VariantId;
  deltaType: DeltaType;
  componentId: string | null;
  fieldId: string | null;
  overrideValue: unknown;
  replacementComponentId: string | null;
  newComponentId: string | null;
  positionAfter: string | null;
  createdAt: string;
}

const VARIANT_COLUMNS = 'id, product_id, name, slug, description, is_default, created_at, updated_at';

function toVariant(raw: Record<string, unknown>): ProductVariantRow {
  return {
    id: raw.id as VariantId,
    productId: raw.product_id as ProductId,
    name: raw.name as string,
    slug: raw.slug as string,
    description: (raw.description as string | null) ?? null,
    isDefault: Boolean(raw.is_default),
    createdAt: raw.created_at as string,
    updatedAt: raw.updated_at as string,
  };
}

/** A product's variants, newest first. */
export async function listVariants(
  client: SupabaseClient,
  productId: ProductId,
): Promise<ProductVariantRow[]> {
  const { data, error } = await client
    .from('product_variants')
    .select(VARIANT_COLUMNS)
    .eq('product_id', productId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(`listVariants: ${error.message}`);
  return (data ?? []).map((r) => toVariant(r as Record<string, unknown>));
}

/** One variant, or null. */
export async function getVariant(
  client: SupabaseClient,
  variantId: VariantId,
): Promise<ProductVariantRow | null> {
  const { data, error } = await client
    .from('product_variants')
    .select(VARIANT_COLUMNS)
    .eq('id', variantId)
    .maybeSingle();
  if (error) throw new Error(`getVariant: ${error.message}`);
  return data ? toVariant(data as Record<string, unknown>) : null;
}

/**
 * Create a variant on a product. The slug is derived from the name and made unique
 * within the product (the `(product_id, slug)` unique constraint) by suffixing.
 */
export async function createVariant(
  client: SupabaseClient,
  input: {
    workspaceId: WorkspaceId;
    productId: ProductId;
    name: string;
    description?: string | null;
    userId: UserId;
  },
): Promise<VariantId> {
  const base = slugifyVariantName(input.name);
  const { data: existing, error: exErr } = await client
    .from('product_variants')
    .select('slug')
    .eq('product_id', input.productId);
  if (exErr) throw new Error(`createVariant.slugs: ${exErr.message}`);
  const taken = new Set((existing ?? []).map((r) => (r as { slug: string }).slug));
  let slug = base;
  for (let i = 2; taken.has(slug); i += 1) slug = `${base}-${i}`;

  const { data, error } = await client
    .from('product_variants')
    .insert({
      workspace_id: input.workspaceId,
      product_id: input.productId,
      name: input.name,
      slug,
      description: input.description ?? null,
      created_by: input.userId,
      updated_by: input.userId,
    })
    .select('id')
    .single();
  if (error) throw new Error(`createVariant: ${error.message}`);
  return data.id as VariantId;
}

/** Rename a variant. */
export async function renameVariant(
  client: SupabaseClient,
  input: { variantId: VariantId; name: string; userId: UserId },
): Promise<void> {
  const { error } = await client
    .from('product_variants')
    .update({ name: input.name, updated_by: input.userId })
    .eq('id', input.variantId);
  if (error) throw new Error(`renameVariant: ${error.message}`);
}

/** Delete a variant (its deltas cascade away, 0010). */
export async function deleteVariant(client: SupabaseClient, variantId: VariantId): Promise<void> {
  const { error } = await client.from('product_variants').delete().eq('id', variantId);
  if (error) throw new Error(`deleteVariant: ${error.message}`);
}

/**
 * Make `variantId` the product's default (the base URL redirects to it). The
 * `product_variants_one_default_idx` partial unique index permits one default per
 * product, so the previous default is cleared first.
 */
export async function setVariantDefault(
  client: SupabaseClient,
  input: { productId: ProductId; variantId: VariantId; userId: UserId },
): Promise<void> {
  const { error: clearErr } = await client
    .from('product_variants')
    .update({ is_default: false, updated_by: input.userId })
    .eq('product_id', input.productId)
    .eq('is_default', true)
    .neq('id', input.variantId);
  if (clearErr) throw new Error(`setVariantDefault.clear: ${clearErr.message}`);
  const { error } = await client
    .from('product_variants')
    .update({ is_default: true, updated_by: input.userId })
    .eq('id', input.variantId);
  if (error) throw new Error(`setVariantDefault: ${error.message}`);
}

const DELTA_COLUMNS =
  'id, variant_id, delta_type, component_id, field_id, override_value, replacement_component_id, new_component_id, position_after, created_at';

function toDelta(raw: Record<string, unknown>): VariantDeltaRow {
  return {
    id: raw.id as VariantDeltaId,
    variantId: raw.variant_id as VariantId,
    deltaType: raw.delta_type as DeltaType,
    componentId: (raw.component_id as string | null) ?? null,
    fieldId: (raw.field_id as string | null) ?? null,
    overrideValue: raw.override_value ?? null,
    replacementComponentId: (raw.replacement_component_id as string | null) ?? null,
    newComponentId: (raw.new_component_id as string | null) ?? null,
    positionAfter: (raw.position_after as string | null) ?? null,
    createdAt: raw.created_at as string,
  };
}

/** A variant's deltas in application order (created_at ascending). */
export async function listVariantDeltas(
  client: SupabaseClient,
  variantId: VariantId,
): Promise<VariantDeltaRow[]> {
  const { data, error } = await client
    .from('variant_deltas')
    .select(DELTA_COLUMNS)
    .eq('variant_id', variantId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`listVariantDeltas: ${error.message}`);
  return (data ?? []).map((r) => toDelta(r as Record<string, unknown>));
}

/** Map a typed delta input to the (sparse) `variant_deltas` columns it uses. */
function deltaColumns(input: VariantDeltaInput): Record<string, unknown> {
  switch (input.type) {
    case 'SCALAR_OVERRIDE':
      return {
        delta_type: input.type,
        component_id: input.componentId,
        field_id: input.fieldId,
        override_value: input.overrideValue,
      };
    case 'COMPONENT_SWAP':
      return {
        delta_type: input.type,
        component_id: input.componentId,
        replacement_component_id: input.replacementComponentId,
      };
    case 'COMPONENT_REMOVE':
      return { delta_type: input.type, component_id: input.componentId };
    case 'COMPONENT_ADD':
      return {
        delta_type: input.type,
        new_component_id: input.newComponentId,
        position_after: input.positionAfter ?? null,
      };
  }
}

/** Append a delta to a variant. Validation of the input shape is the caller's. */
export async function addVariantDelta(
  client: SupabaseClient,
  input: { workspaceId: WorkspaceId; variantId: VariantId; delta: VariantDeltaInput; userId: UserId },
): Promise<VariantDeltaId> {
  const { data, error } = await client
    .from('variant_deltas')
    .insert({
      workspace_id: input.workspaceId,
      variant_id: input.variantId,
      ...deltaColumns(input.delta),
      created_by: input.userId,
    })
    .select('id')
    .single();
  if (error) throw new Error(`addVariantDelta: ${error.message}`);
  return data.id as VariantDeltaId;
}

/** Remove a delta from a variant. */
export async function removeVariantDelta(
  client: SupabaseClient,
  deltaId: VariantDeltaId,
): Promise<void> {
  const { error } = await client.from('variant_deltas').delete().eq('id', deltaId);
  if (error) throw new Error(`removeVariantDelta: ${error.message}`);
}

export interface ResolvedVariantSpec {
  variant: ProductVariantRow;
  entries: ResolvedSpecEntry[];
  warnings: VariantResolutionWarning[];
}

/**
 * V.2 — compute a variant's resolved spec at query time (§3.3): the base product's
 * assembled spec with the variant's deltas applied in order. Pulls the field sets
 * for any component a SWAP/ADD introduces, then runs the pure engine. Returns null
 * if the variant doesn't exist. (Redis caching is a later optimisation — at query
 * time the result is always current by definition, so there is nothing to drift.)
 */
export async function loadResolvedVariantSpec(
  client: SupabaseClient,
  variantId: VariantId,
): Promise<ResolvedVariantSpec | null> {
  const variant = await getVariant(client, variantId);
  if (!variant) return null;

  const baseFields = await loadGenerationFields(client, variant.productId);
  const base: ResolvedSpecEntry[] = baseFields.map((f) => ({
    fieldId: f.id,
    name: f.name,
    category: f.category,
    type: f.type,
    value: f.value,
    unitId: f.unit_id,
    currentVersionId: f.current_version_id,
    owner: f.owner,
    componentId: f.component_id,
    componentName: f.component_name,
    origin: 'base',
    overridden: false,
  }));

  const deltas = await listVariantDeltas(client, variantId);

  // The components a SWAP/ADD introduces (their fields aren't in the base spec).
  const introduced = [
    ...new Set(
      deltas
        .flatMap((d) => [d.replacementComponentId, d.newComponentId])
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const componentFieldsById: Record<string, ResolvedSpecEntry[]> = {};
  const componentNamesById: Record<string, string> = {};
  if (introduced.length > 0) {
    const { data: comps, error: cErr } = await client
      .from('components')
      .select('id, name')
      .in('id', introduced);
    if (cErr) throw new Error(`loadResolvedVariantSpec.components: ${cErr.message}`);
    for (const c of comps ?? []) componentNamesById[(c as { id: string }).id] = (c as { name: string }).name;

    const { data: cf, error: cfErr } = await client
      .from('spec_fields')
      .select('id, name, category, type, value, unit_id, current_version_id, component_id')
      .in('component_id', introduced)
      .is('archived_at', null);
    if (cfErr) throw new Error(`loadResolvedVariantSpec.componentFields: ${cfErr.message}`);
    for (const row of cf ?? []) {
      const r = row as Record<string, unknown>;
      const cid = r.component_id as string;
      (componentFieldsById[cid] ??= []).push({
        fieldId: r.id as string,
        name: r.name as string,
        category: r.category as string,
        type: r.type as FieldType,
        value: (r.value as FieldValue | null) ?? null,
        unitId: (r.unit_id as string | null) ?? null,
        currentVersionId: (r.current_version_id as string | null) ?? null,
        owner: 'component',
        componentId: cid,
        componentName: componentNamesById[cid] ?? null,
        origin: 'base',
        overridden: false,
      });
    }
  }

  const forResolution: VariantDeltaForResolution[] = deltas.map((d) => ({
    type: d.deltaType,
    componentId: d.componentId,
    fieldId: d.fieldId,
    overrideValue: (d.overrideValue as FieldValue | null) ?? null,
    replacementComponentId: d.replacementComponentId,
    newComponentId: d.newComponentId,
  }));

  const { entries, warnings } = resolveVariantSpec({
    base,
    componentFieldsById,
    componentNamesById,
    deltas: forResolution,
  });
  return { variant, entries, warnings };
}

export interface VariantSpecResolution {
  variant: ProductVariantRow;
  /** Keyed by field id — what spec_table / chart blocks read at render time. */
  resolution: SpecFieldResolution;
  /** Keyed by field id — token rewrites so inline spec tokens show variant values. */
  replacements: Record<string, SpecTokenReplacement>;
  /** The components present in this variant's resolved spec (for V.4 DERIVED scope). */
  componentIds: string[];
  warnings: VariantResolutionWarning[];
}

/**
 * R.7 — resolve a document's spec tokens against a **variant's** resolved spec
 * (Content Reuse §3.6 / Variants §5.3). A variant shares the base product's
 * document; previewing it as a variant means every spec token — including those
 * inside embedded snippets — shows the variant's value. Returns both the field
 * resolution (for spec_table/chart, read live) and per-field token replacements
 * (for inline tokens, whose display value is baked and must be rewritten). Null if
 * the variant doesn't exist.
 */
export async function resolveSpecFieldsForVariant(
  client: SupabaseClient,
  variantId: VariantId,
  workspaceId: WorkspaceId,
): Promise<VariantSpecResolution | null> {
  const resolved = await loadResolvedVariantSpec(client, variantId);
  if (!resolved) return null;
  const units = await listUnits(client, workspaceId);
  const unitSymbol = new Map(units.map((u) => [u.id as string, u.symbol]));

  const resolution: SpecFieldResolution = {};
  const replacements: Record<string, SpecTokenReplacement> = {};
  for (const e of resolved.entries) {
    const symbol = e.unitId ? (unitSymbol.get(e.unitId) ?? null) : null;
    resolution[e.fieldId] = {
      name: e.name,
      type: e.type,
      value: e.value,
      unitSymbol: symbol,
      ownerName: e.componentName,
    };
    replacements[e.fieldId] = {
      fieldVersionId: e.currentVersionId ?? '',
      displayValue: formatFieldValue(e.type, e.value, symbol ?? undefined),
    };
  }
  const componentIds = [
    ...new Set(resolved.entries.map((e) => e.componentId).filter((c): c is string => Boolean(c))),
  ];
  return { variant: resolved.variant, resolution, replacements, componentIds, warnings: resolved.warnings };
}

export interface DocumentVariantStaleness {
  /** Distinct stale field names in the document. */
  staleFields: string[];
  /** Variants that inherit at least one stale field (so are themselves stale). */
  affectedVariants: { id: VariantId; name: string }[];
  /** Variant ids affected, for quick membership tests (e.g. preview suppression). */
  affectedVariantIds: Set<string>;
}

/**
 * V.7 — which of a document's variants are stale (§4.7). A base spec change makes
 * a variant stale unless the variant pins that field (SCALAR_OVERRIDE) or dropped
 * its component (REMOVE/SWAP). The base is always affected when any field is
 * stale; this returns the variant set. Null when nothing is stale or there are no
 * variants.
 */
export async function loadDocumentVariantStaleness(
  client: SupabaseClient,
  documentId: DocumentId,
  productId: ProductId,
): Promise<DocumentVariantStaleness | null> {
  const stale = await listStaleReferencesForDocument(client, documentId);
  if (stale.length === 0) return null;
  const variants = await listVariants(client, productId);
  if (variants.length === 0) return null;

  const affectedVariants: { id: VariantId; name: string }[] = [];
  for (const v of variants) {
    const deltas = await listVariantDeltas(client, v.id);
    const forCheck = deltas.map((d) => ({
      type: d.deltaType,
      componentId: d.componentId,
      fieldId: d.fieldId,
    }));
    const affected = stale.some((s) =>
      isVariantAffectedByFieldChange({ fieldId: s.fieldId, componentId: s.componentId }, forCheck),
    );
    if (affected) affectedVariants.push({ id: v.id, name: v.name });
  }

  return {
    staleFields: [...new Set(stale.map((s) => s.fieldName))],
    affectedVariants,
    affectedVariantIds: new Set(affectedVariants.map((v) => v.id as string)),
  };
}

/** One source block resolved for a variant: its visibility + rewritten content. */
export interface ResolvedVariantBlock<TBlock> {
  block: TBlock;
  visible: boolean;
  /** Token-rewritten content when visible; null when the block is scoped out. */
  content: BlockContent | null;
}

export interface VariantBlockResolution<TBlock> {
  resolved: VariantSpecResolution;
  blocks: ResolvedVariantBlock<TBlock>[];
  /** The visible source blocks, in order (for preflight / reference wiring). */
  visibleBlocks: TBlock[];
  /** The visible blocks' token-rewritten content, in order (the render/freeze tree). */
  visibleContent: BlockContent[];
  hiddenCount: number;
}

/**
 * V.4 + R.7 — THE variant resolution pipeline: resolve the variant's spec, drop
 * blocks its scope excludes, and rewrite the survivors' inline tokens to the
 * variant's values. The in-app "preview as variant", the variant compare view,
 * and `publishVariantAction`'s freeze are all this one computation — the preview
 * is the promise of what the publish freezes, so they must never drift.
 * Returns null when the variant doesn't exist. Pass `scopes` when the caller
 * already loaded them (the compare page shares one scope map across two variants).
 */
export async function resolveVariantBlocks<TBlock extends { id: string; content: BlockContent }>(
  client: SupabaseClient,
  input: {
    variantId: VariantId;
    workspaceId: WorkspaceId;
    blocks: readonly TBlock[];
    scopes?: Map<string, BlockVariantScopeRow>;
  },
): Promise<VariantBlockResolution<TBlock> | null> {
  const [resolved, scopes] = await Promise.all([
    resolveSpecFieldsForVariant(client, input.variantId, input.workspaceId),
    input.scopes ?? loadBlockVariantScopes(client, input.blocks.map((b) => b.id)),
  ]);
  if (!resolved) return null;

  const componentIds = new Set(resolved.componentIds);
  const blocks: ResolvedVariantBlock<TBlock>[] = input.blocks.map((block) => {
    const visible = isBlockVisibleForVariant(scopes.get(block.id), {
      variantId: resolved.variant.id,
      componentIds,
    });
    return {
      block,
      visible,
      content: visible ? applyTokenReplacements(block.content, resolved.replacements) : null,
    };
  });
  const visible = blocks.filter((b) => b.visible);
  return {
    resolved,
    blocks,
    visibleBlocks: visible.map((b) => b.block),
    visibleContent: visible.map((b) => b.content!),
    hiddenCount: blocks.length - visible.length,
  };
}
