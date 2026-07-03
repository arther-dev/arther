import type { SupabaseClient } from '@supabase/supabase-js';
import { formatFieldValue } from '@arther/types';
import type { DocumentId, FieldType, FieldValue } from '@arther/types';

/**
 * G6.4/G6.5 — the review-item data layer behind the dashboard's review modal
 * and the document page's chart-flag strip. Reads run under RLS (member read
 * policies on the 0006 tables); resolutions are editor-gated by `sri_write` /
 * `sori_write`. The modal shows the "what changed" context the propagation
 * engine recorded (`field_change_diffs`) next to the thing under review — the
 * flagged section for a `section_review`, the held override value vs. the
 * field's new global value for an `override_review` (spec §3.6/§5.3).
 */

/** One `field_change_diffs` row, shaped for the modal's "what changed" panel. */
export interface FieldChangeDiffView {
  id: string;
  fieldName: string | null;
  componentName: string | null;
  oldDisplayValue: string | null;
  newDisplayValue: string | null;
  changedAt: string;
}

function mapDiff(r: Record<string, unknown>): FieldChangeDiffView {
  return {
    id: r.id as string,
    fieldName: (r.field_name as string | null) ?? null,
    componentName: (r.component_name as string | null) ?? null,
    oldDisplayValue: (r.old_display_value as string | null) ?? null,
    newDisplayValue: (r.new_display_value as string | null) ?? null,
    changedAt: r.changed_at as string,
  };
}

export interface SectionReviewContext {
  id: string;
  documentId: string;
  sectionName: string;
  fieldCategory: string | null;
  status: 'pending' | 'approved' | 'changes_requested';
  affectedBlockIds: string[];
  /** The field changes that triggered this item, newest first. */
  diffs: FieldChangeDiffView[];
}

/** The section review item + its triggering diffs (modal left panel). */
export async function getSectionReviewContext(
  client: SupabaseClient,
  id: string,
): Promise<SectionReviewContext | null> {
  const { data, error } = await client
    .from('section_review_items')
    .select('id, document_id, section_name, field_category, status, field_change_diffs, affected_block_ids')
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`getSectionReviewContext: ${error.message}`);
  if (!data) return null;

  const diffIds = ((data.field_change_diffs as string[] | null) ?? []).filter(
    (d): d is string => typeof d === 'string',
  );
  let diffs: FieldChangeDiffView[] = [];
  if (diffIds.length > 0) {
    const { data: diffRows, error: diffErr } = await client
      .from('field_change_diffs')
      .select('id, field_name, component_name, old_display_value, new_display_value, changed_at')
      .in('id', diffIds)
      .order('changed_at', { ascending: false });
    if (diffErr) throw new Error(`getSectionReviewContext: ${diffErr.message}`);
    diffs = (diffRows ?? []).map(mapDiff);
  }

  return {
    id: data.id as string,
    documentId: data.document_id as string,
    sectionName: data.section_name as string,
    fieldCategory: (data.field_category as string | null) ?? null,
    status: data.status as SectionReviewContext['status'],
    affectedBlockIds: ((data.affected_block_ids as string[] | null) ?? []).filter(
      (b): b is string => typeof b === 'string',
    ),
    diffs,
  };
}

export interface OverrideReviewContext {
  id: string;
  productId: string;
  fieldId: string;
  fieldName: string | null;
  status: 'pending' | 'confirmed' | 'updated' | 'removed';
  /** The held override value, formatted like the spec surfaces format it. */
  overrideDisplay: string;
  /** The change that triggered the item — old/new GLOBAL value of the field. */
  diff: FieldChangeDiffView | null;
}

/** The override review item + its triggering diff (the "act here" card context). */
export async function getOverrideReviewContext(
  client: SupabaseClient,
  id: string,
): Promise<OverrideReviewContext | null> {
  const { data, error } = await client
    .from('scalar_override_review_items')
    .select(
      'id, product_id, field_id, field_name, override_value, status, field_change_diff_id, spec_fields!inner(type, unit_id)',
    )
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(`getOverrideReviewContext: ${error.message}`);
  if (!data) return null;

  const field = (Array.isArray(data.spec_fields) ? data.spec_fields[0] : data.spec_fields) as {
    type: FieldType;
    unit_id: string | null;
  };

  // The unit symbol so the override renders as '24 V', matching the spec grid.
  let unitSymbol: string | undefined;
  if (field.unit_id) {
    const { data: unit } = await client
      .from('units')
      .select('symbol')
      .eq('id', field.unit_id)
      .maybeSingle();
    unitSymbol = (unit?.symbol as string | undefined) ?? undefined;
  }

  let diff: FieldChangeDiffView | null = null;
  const diffId = data.field_change_diff_id as string | null;
  if (diffId) {
    const { data: diffRow, error: diffErr } = await client
      .from('field_change_diffs')
      .select('id, field_name, component_name, old_display_value, new_display_value, changed_at')
      .eq('id', diffId)
      .maybeSingle();
    if (diffErr) throw new Error(`getOverrideReviewContext: ${diffErr.message}`);
    diff = diffRow ? mapDiff(diffRow) : null;
  }

  return {
    id: data.id as string,
    productId: data.product_id as string,
    fieldId: data.field_id as string,
    fieldName: (data.field_name as string | null) ?? null,
    status: data.status as OverrideReviewContext['status'],
    overrideDisplay: formatFieldValue(
      field.type,
      (data.override_value as FieldValue | null) ?? null,
      unitSymbol,
    ),
    diff,
  };
}

/** Resolve a section review item (spec §5.4 — Approve section / Edit prose paths). */
export async function resolveSectionReview(
  client: SupabaseClient,
  input: {
    id: string;
    status: 'approved' | 'changes_requested';
    notes?: string | null;
    resolvedBy: string;
  },
): Promise<void> {
  const { error } = await client
    .from('section_review_items')
    .update({
      status: input.status,
      notes: input.notes ?? null,
      resolved_at: new Date().toISOString(),
      resolved_by: input.resolvedBy,
    })
    .eq('id', input.id);
  if (error) throw new Error(`resolveSectionReview: ${error.message}`);
}

/** Resolve an override review item (spec §4.5 — confirmed / updated / removed). */
export async function resolveOverrideReview(
  client: SupabaseClient,
  input: {
    id: string;
    status: 'confirmed' | 'updated' | 'removed';
    notes?: string | null;
    resolvedBy: string;
  },
): Promise<void> {
  const { error } = await client
    .from('scalar_override_review_items')
    .update({
      status: input.status,
      resolution_notes: input.notes ?? null,
      resolved_at: new Date().toISOString(),
      resolved_by: input.resolvedBy,
    })
    .eq('id', input.id);
  if (error) throw new Error(`resolveOverrideReview: ${error.message}`);
}

/** One unresolved chart configuration flag on a document (spec §4.7). */
export interface ChartConfigurationFlagRow {
  id: string;
  blockId: string;
  fieldId: string;
  fieldName: string;
  missingColumnId: string | null;
  detectedAt: string;
}

/**
 * The document's OPEN chart flags — charts whose table field lost a column they
 * were configured on. Surfaces on the document page next to the staleness
 * banners (not the dashboard: a flag, not a review item — spec §3.1).
 */
export async function listChartFlagsForDocument(
  client: SupabaseClient,
  documentId: DocumentId,
): Promise<ChartConfigurationFlagRow[]> {
  const { data, error } = await client
    .from('chart_configuration_flags')
    .select('id, block_id, field_id, missing_column_id, detected_at, spec_fields!inner(name)')
    .eq('document_id', documentId)
    .is('resolved_at', null)
    .order('detected_at', { ascending: false });
  if (error) throw new Error(`listChartFlagsForDocument: ${error.message}`);
  return (data ?? []).map((r) => {
    const field = (Array.isArray(r.spec_fields) ? r.spec_fields[0] : r.spec_fields) as {
      name: string;
    };
    return {
      id: r.id as string,
      blockId: r.block_id as string,
      fieldId: r.field_id as string,
      fieldName: field?.name ?? '',
      missingColumnId: (r.missing_column_id as string | null) ?? null,
      detectedAt: r.detected_at as string,
    };
  });
}
