import type { SupabaseClient } from '@supabase/supabase-js';
import {
  coalesceReviewSections,
  formatFieldValue,
  planFieldPropagation,
  type BlockId,
  type CoalescedReviewSection,
  type DocumentId,
  type DocumentRevisionId,
  type FieldType,
  type FieldValue,
  type PropagationBlock,
  type ReviewContribution,
  type SpecFieldId,
  type UserId,
} from '@arther/types';
import { scopedServiceQuery, type WorkspaceScope } from './guard';
import { loadRevisionBlocks, updateBlock } from './documents';
import { resolveDomainOwnersForDocument } from './domain-ownership';

/**
 * G6.2 — two-speed propagation (Smart Spec Tracking, architecture §5.2). After a
 * field value advances (a new `field_versions` row + moved `current_version_id`),
 * every document that cites the field is brought up to date in its WORKING COPY:
 *
 *   • inline spec tokens get the new value snapshot (both speeds);
 *   • the stale `block_spec_references` anchors advance to the current version,
 *     so spec tables/charts (live views) and the G6.1 staleness banner clear;
 *   • for PUBLISHED documents, stale PROSE sections become `section_review_items`
 *     routed to the resolved domain owner (G6.3) + a `dashboard_action_items`
 *     row, and the document flips to `needs_review`. Draft documents get the
 *     silent auto-update only (spec §4, line 486).
 *
 * Published snapshots are never touched — propagation writes only to `blocks` in
 * the current revision (invariant 5 / G6.7). Runs under the service role with an
 * explicit workspace scope (guardrail 1); the heavy classification + token
 * rewrite is the pure `@arther/types` engine. The single-field path
 * (`propagateFieldChange`) and the G6.2b import batch (`propagateImportBatch`)
 * share one write core below — they differ only in the review/notification
 * fan-out (per-section action items vs. a coalesced per-assignee digest).
 *
 * Runs on the Trigger.dev durable runner (the `propagate-spec-change` task, G1.2)
 * when `TRIGGER_SECRET_KEY` is provisioned; keyless envs (CI/local) run it inline
 * behind the field-save action as the best-effort fallback.
 */
export interface PropagationSummary {
  documentsTouched: number;
  blocksUpdated: number;
  reviewItemsCreated: number;
}

const NONE: PropagationSummary = { documentsTouched: 0, blocksUpdated: 0, reviewItemsCreated: 0 };

// --- The shared write core ----------------------------------------------------

/** One changed spec_fields row as the engine reads it (current version set). */
interface ChangedFieldRow {
  id: string;
  name: string;
  category: string;
  type: FieldType;
  value: FieldValue | null;
  unit_id: string | null;
  component_id: string | null;
  current_version_id: string;
}

/** A field's stale references within one document. */
interface FieldStaleRefs {
  refIds: string[];
  blockIds: Set<string>;
}

/** Everything the per-document write needs to know about one changed field. */
interface FieldChangeContext {
  field: ChangedFieldRow;
  /** The `field_change_diffs` row for this change; review items link to it. */
  diffId: string;
  oldDisplay: string;
  newDisplay: string;
}

function toChangedFieldRow(row: Record<string, unknown>): ChangedFieldRow {
  return {
    id: row.id as string,
    name: row.name as string,
    category: row.category as string,
    type: row.type as FieldType,
    value: (row.value as FieldValue | null) ?? null,
    unit_id: (row.unit_id as string | null) ?? null,
    component_id: (row.component_id as string | null) ?? null,
    current_version_id: row.current_version_id as string,
  };
}

/**
 * Old/new display values + one `field_change_diffs` row per changed field (a
 * single bulk insert) — the "what changed" panel's record. Unit symbols and
 * component names resolve by id (workspace-scoped for components), and the
 * old value comes from the latest two versions per field.
 */
async function loadFieldChangeContexts(
  service: SupabaseClient,
  workspaceId: string,
  fields: ChangedFieldRow[],
  changedBy: UserId,
): Promise<Map<string, FieldChangeContext>> {
  // Only the units these fields actually display with.
  const unitIds = [...new Set(fields.map((f) => f.unit_id).filter((u): u is string => u !== null))];
  const unitSymbol = new Map<string, string>();
  if (unitIds.length > 0) {
    const { data: units } = await service.from('units').select('id, symbol').in('id', unitIds);
    for (const u of units ?? []) unitSymbol.set(u.id as string, u.symbol as string);
  }

  // Latest two versions per field — current + previous for the old/new pair.
  type VersionRow = { id: string; value: FieldValue | null; diff: { before?: FieldValue | null } };
  const versionsByField = new Map<string, VersionRow[]>(
    await Promise.all(
      fields.map(async (field): Promise<[string, VersionRow[]]> => {
        const { data: versions } = await service
          .from('field_versions')
          .select('id, value, diff')
          .eq('field_id', field.id)
          .eq('workspace_id', workspaceId)
          .order('changed_at', { ascending: false })
          .limit(2);
        return [
          field.id,
          (versions ?? []).map((v) => ({
            id: v.id as string,
            value: (v.value as FieldValue | null) ?? null,
            diff: (v.diff ?? {}) as { before?: FieldValue | null },
          })),
        ];
      }),
    ),
  );

  const componentIds = [...new Set(fields.map((f) => f.component_id).filter((c): c is string => c !== null))];
  const componentName = new Map<string, string>();
  if (componentIds.length > 0) {
    const { data: components } = await service
      .from('components')
      .select('id, name')
      .in('id', componentIds)
      .eq('workspace_id', workspaceId);
    for (const c of components ?? []) componentName.set(c.id as string, c.name as string);
  }

  const displays = fields.map((field) => {
    const sym = field.unit_id ? unitSymbol.get(field.unit_id) : undefined;
    const versions = versionsByField.get(field.id) ?? [];
    const current = versions[0];
    const previous = versions[1];
    const oldValue = previous?.value ?? current?.diff.before ?? null;
    return {
      field,
      previousVersionId: previous?.id ?? null,
      oldDisplay: formatFieldValue(field.type, oldValue, sym),
      newDisplay: formatFieldValue(field.type, field.value, sym),
    };
  });

  const { data: diffRows, error: diffErr } = await service
    .from('field_change_diffs')
    .insert(
      displays.map((d) => ({
        workspace_id: workspaceId,
        field_id: d.field.id,
        field_name: d.field.name,
        component_id: d.field.component_id,
        component_name: d.field.component_id
          ? (componentName.get(d.field.component_id) ?? null)
          : null,
        old_version_id: d.previousVersionId,
        new_version_id: d.field.current_version_id,
        old_display_value: d.oldDisplay,
        new_display_value: d.newDisplay,
        changed_by: changedBy,
      })),
    )
    .select('id, field_id');
  if (diffErr) throw new Error(`propagation.diff: ${diffErr.message}`);
  const diffIdByField = new Map((diffRows ?? []).map((r) => [r.field_id as string, r.id as string]));

  return new Map(
    displays.map((d) => [
      d.field.id,
      {
        field: d.field,
        diffId: diffIdByField.get(d.field.id)!,
        oldDisplay: d.oldDisplay,
        newDisplay: d.newDisplay,
      },
    ]),
  );
}

/** What one document's propagation produced — the caller does the fan-out. */
interface AppliedDocumentPropagation {
  docTitle: string;
  blocksUpdated: number;
  reviewItems: Array<{ id: string; section: CoalescedReviewSection }>;
}

/**
 * Apply the changed fields' propagation to ONE document's working copy: plan per
 * field (pure engine), rewrite the inline tokens, advance every stale anchor,
 * insert the (section, assignee)-coalesced review items in one call, and flip a
 * published document to `needs_review`. Returns null when the document has no
 * working copy yet. The dashboard fan-out stays with the caller — that is the
 * one deliberate difference between the single-field and batch paths.
 */
async function applyDocumentPropagation(
  service: SupabaseClient,
  workspaceId: string,
  documentId: string,
  perField: Map<string, FieldStaleRefs>,
  ctxByField: Map<string, FieldChangeContext>,
  changedBy: UserId,
): Promise<AppliedDocumentPropagation | null> {
  const { data: doc, error: docErr } = await service
    .from('documents')
    .select('title, current_revision_id')
    .eq('id', documentId)
    .eq('workspace_id', workspaceId)
    .single();
  if (docErr) throw new Error(`propagation.doc: ${docErr.message}`);
  const revisionId = doc.current_revision_id as string | null;
  if (!revisionId) return null; // no working copy yet

  // "Needs review" applies to published documents only (spec §3.2).
  const { count: snapshotCount } = await service
    .from('published_snapshots')
    .select('id', { count: 'exact', head: true })
    .eq('document_id', documentId)
    .is('archived_at', null);
  const published = (snapshotCount ?? 0) > 0;

  // Resolve owners for every category this document's changed fields touch.
  const categories = [...new Set([...perField.keys()].map((fid) => ctxByField.get(fid)!.field.category))];
  const owners = published
    ? await resolveDomainOwnersForDocument(service, documentId as DocumentId, categories)
    : null;

  const rows = await loadRevisionBlocks(service, revisionId as DocumentRevisionId);
  const blocks: PropagationBlock[] = rows.map((b) => ({ id: b.id, type: b.type, content: b.content }));

  let blocksUpdated = 0;
  const contributions: ReviewContribution[] = [];
  for (const [fieldId, { refIds, blockIds }] of perField) {
    const ctx = ctxByField.get(fieldId)!;
    const category = ctx.field.category;
    const plan = planFieldPropagation({
      blocks,
      staleBlockIds: blockIds,
      fieldId,
      category,
      replacement: { fieldVersionId: ctx.field.current_version_id, displayValue: ctx.newDisplay },
      published,
      ownerForCategory: owners?.get(category)?.ownerUserId ?? null,
      defaultSection: doc.title as string,
    });

    // Structured auto-update: rewrite the inline tokens in the working copy …
    await Promise.all(
      plan.blockUpdates.map((update) =>
        updateBlock(service, update.blockId as BlockId, {
          content: update.content,
          textContent: update.textContent,
          userId: changedBy,
        }),
      ),
    );
    blocksUpdated += plan.blockUpdates.length;

    // … and advance every stale anchor (covers spec tables/charts with no inline token).
    const { error: advanceErr } = await service
      .from('block_spec_references')
      .update({ field_version_id: ctx.field.current_version_id })
      .in('id', refIds)
      .eq('workspace_id', workspaceId);
    if (advanceErr) throw new Error(`propagation.advance: ${advanceErr.message}`);

    contributions.push({ diffId: ctx.diffId, sections: plan.reviewSections });
  }

  // Prose path (published only): one review item per (section, assignee), in one
  // insert. A single field contributes one section each, so coalescing is a
  // no-op there; a batch merges every field touching the same section.
  const coalesced = coalesceReviewSections(contributions);
  let reviewItems: AppliedDocumentPropagation['reviewItems'] = [];
  if (coalesced.length > 0) {
    const { data: items, error: itemErr } = await service
      .from('section_review_items')
      .insert(
        coalesced.map((section) => ({
          workspace_id: workspaceId,
          document_id: documentId,
          section_name: section.sectionName,
          field_category: section.category,
          assigned_to: section.ownerUserId,
          field_change_diffs: section.diffIds,
          affected_block_ids: section.blockIds,
        })),
      )
      .select('id');
    if (itemErr) throw new Error(`propagation.reviewItem: ${itemErr.message}`);
    reviewItems = (items ?? []).map((item, i) => ({ id: item.id as string, section: coalesced[i]! }));
  }

  if (published) {
    const { data: existing } = await service
      .from('document_review_states')
      .select('triggered_by_field_ids')
      .eq('document_id', documentId)
      .maybeSingle();
    const triggered = new Set<string>([
      ...((existing?.triggered_by_field_ids as string[] | null) ?? []),
      ...perField.keys(),
    ]);
    const { error: stateErr } = await service.from('document_review_states').upsert(
      {
        workspace_id: workspaceId,
        document_id: documentId,
        state: 'needs_review',
        triggered_at: new Date().toISOString(),
        triggered_by_field_ids: [...triggered],
      },
      { onConflict: 'document_id' },
    );
    if (stateErr) throw new Error(`propagation.state: ${stateErr.message}`);
  }

  return { docTitle: doc.title as string, blocksUpdated, reviewItems };
}

// --- The two entry points -----------------------------------------------------

export async function propagateFieldChange(
  service: SupabaseClient,
  scope: WorkspaceScope,
  input: { fieldId: SpecFieldId; changedBy: UserId },
): Promise<PropagationSummary> {
  return scopedServiceQuery(scope, async ({ workspaceId }) => {
    const { fieldId, changedBy } = input;

    // The field + its current value snapshot.
    const { data: field, error: fieldErr } = await service
      .from('spec_fields')
      .select('id, name, category, type, value, unit_id, component_id, current_version_id')
      .eq('id', fieldId)
      .eq('workspace_id', workspaceId)
      .single();
    if (fieldErr) throw new Error(`propagateFieldChange.field: ${fieldErr.message}`);
    const currentVersionId = field.current_version_id as string | null;
    if (!currentVersionId) return NONE; // no value yet → nothing cites a version

    // The blocks whose anchored version is no longer current — grouped by document.
    const { data: staleRefs, error: refsErr } = await service
      .from('block_spec_references')
      .select('id, block_id, document_id')
      .eq('workspace_id', workspaceId)
      .eq('field_id', fieldId)
      .neq('field_version_id', currentVersionId);
    if (refsErr) throw new Error(`propagateFieldChange.refs: ${refsErr.message}`);
    if (!staleRefs || staleRefs.length === 0) return NONE;

    const byDocument = new Map<string, FieldStaleRefs>();
    for (const r of staleRefs) {
      const docId = r.document_id as string;
      const entry = byDocument.get(docId) ?? { refIds: [], blockIds: new Set<string>() };
      entry.refIds.push(r.id as string);
      entry.blockIds.add(r.block_id as string);
      byDocument.set(docId, entry);
    }

    const ctxByField = await loadFieldChangeContexts(
      service,
      workspaceId,
      [toChangedFieldRow(field)],
      changedBy,
    );
    const ctx = ctxByField.get(fieldId)!;

    let documentsTouched = 0;
    let blocksUpdated = 0;
    let reviewItemsCreated = 0;

    for (const [documentId, staleForDoc] of byDocument) {
      const applied = await applyDocumentPropagation(
        service,
        workspaceId,
        documentId,
        new Map([[fieldId as string, staleForDoc]]),
        ctxByField,
        changedBy,
      );
      if (!applied) continue;
      documentsTouched += 1;
      blocksUpdated += applied.blocksUpdated;
      reviewItemsCreated += applied.reviewItems.length;

      // Single-field fan-out: one dashboard action item per flagged section,
      // titled with the section + field so the owner sees the exact change.
      for (const { id, section } of applied.reviewItems) {
        if (!section.ownerUserId) continue;
        const { error: actionErr } = await service.from('dashboard_action_items').insert({
          workspace_id: workspaceId,
          type: 'section_review',
          assigned_to: section.ownerUserId,
          reference_id: id,
          title: `Review "${section.sectionName}" — ${ctx.field.name} changed`,
          context: `${ctx.oldDisplay} → ${ctx.newDisplay}`,
          document_id: documentId,
        });
        if (actionErr) throw new Error(`propagateFieldChange.action: ${actionErr.message}`);
      }
    }

    return { documentsTouched, blocksUpdated, reviewItemsCreated };
  });
}

/**
 * G6.2b — batch propagation for an import commit. One pass for the whole session:
 * a single staleness sweep over every changed field, then per document the stale
 * fields are propagated together and their prose-review sections are **coalesced
 * per (section, assignee)** — so a re-import that moves a dozen values touching
 * one section becomes one review item listing a dozen diffs, not a dozen items.
 * Each affected assignee gets **one digest** dashboard action per document rather
 * than one per field. The structured auto-update (token rewrite + anchor advance)
 * is identical to the single-field path (the shared core above); only the
 * review/notification fan-out is coalesced. Best-effort, behind the import
 * commit; durable via the `propagate-spec-change` task when provisioned (G1.2),
 * inline otherwise. (Cross-document, per-assignee
 * digest delivery is the Feature 6 notification system's job — this coalesces
 * the dashboard items it reads.)
 */
export interface BatchPropagationSummary extends PropagationSummary {
  fieldsChanged: number;
  digestsCreated: number;
}

export async function propagateImportBatch(
  service: SupabaseClient,
  scope: WorkspaceScope,
  input: { fieldIds: SpecFieldId[]; changedBy: UserId },
): Promise<BatchPropagationSummary> {
  return scopedServiceQuery(scope, async ({ workspaceId }) => {
    const { changedBy } = input;
    const fieldIds = [...new Set(input.fieldIds)];
    const empty: BatchPropagationSummary = {
      fieldsChanged: 0,
      documentsTouched: 0,
      blocksUpdated: 0,
      reviewItemsCreated: 0,
      digestsCreated: 0,
    };
    if (fieldIds.length === 0) return empty;

    // The changed fields + their current value snapshots.
    const { data: fields, error: fieldsErr } = await service
      .from('spec_fields')
      .select('id, name, category, type, value, unit_id, component_id, current_version_id')
      .in('id', fieldIds)
      .eq('workspace_id', workspaceId);
    if (fieldsErr) throw new Error(`propagateImportBatch.fields: ${fieldsErr.message}`);
    const fieldById = new Map((fields ?? []).map((f) => [f.id as string, f]));

    // Single staleness sweep across every changed field; group by document → field.
    const { data: staleRefs, error: refsErr } = await service
      .from('block_spec_references')
      .select('id, block_id, document_id, field_id, field_version_id')
      .in('field_id', fieldIds)
      .eq('workspace_id', workspaceId);
    if (refsErr) throw new Error(`propagateImportBatch.refs: ${refsErr.message}`);

    const byDocument = new Map<string, Map<string, FieldStaleRefs>>();
    const staleFieldIds = new Set<string>();
    for (const r of staleRefs ?? []) {
      const field = fieldById.get(r.field_id as string);
      const currentVersionId = field?.current_version_id as string | null | undefined;
      if (!currentVersionId || r.field_version_id === currentVersionId) continue; // current → not stale
      staleFieldIds.add(r.field_id as string);
      const docId = r.document_id as string;
      const perField = byDocument.get(docId) ?? new Map<string, FieldStaleRefs>();
      const entry = perField.get(r.field_id as string) ?? { refIds: [], blockIds: new Set<string>() };
      entry.refIds.push(r.id as string);
      entry.blockIds.add(r.block_id as string);
      perField.set(r.field_id as string, entry);
      byDocument.set(docId, perField);
    }
    if (staleFieldIds.size === 0) return empty;

    const ctxByField = await loadFieldChangeContexts(
      service,
      workspaceId,
      [...staleFieldIds].map((id) => toChangedFieldRow(fieldById.get(id)!)),
      changedBy,
    );

    let blocksUpdated = 0;
    let reviewItemsCreated = 0;
    let digestsCreated = 0;
    let documentsTouched = 0;

    for (const [documentId, perField] of byDocument) {
      const applied = await applyDocumentPropagation(
        service,
        workspaceId,
        documentId,
        perField,
        ctxByField,
        changedBy,
      );
      if (!applied) continue;
      documentsTouched += 1;
      blocksUpdated += applied.blocksUpdated;
      reviewItemsCreated += applied.reviewItems.length;

      // Batch fan-out: one digest dashboard action per assignee for this document.
      const firstItemByOwner = new Map<string, string>();
      const sectionsByOwner = new Map<string, number>();
      for (const { id, section } of applied.reviewItems) {
        if (!section.ownerUserId) continue;
        if (!firstItemByOwner.has(section.ownerUserId)) firstItemByOwner.set(section.ownerUserId, id);
        sectionsByOwner.set(section.ownerUserId, (sectionsByOwner.get(section.ownerUserId) ?? 0) + 1);
      }
      if (sectionsByOwner.size > 0) {
        const { error: actionErr } = await service.from('dashboard_action_items').insert(
          [...sectionsByOwner].map(([ownerUserId, sectionCount]) => ({
            workspace_id: workspaceId,
            type: 'section_review',
            assigned_to: ownerUserId,
            reference_id: firstItemByOwner.get(ownerUserId)!,
            title: `Review ${sectionCount} section${sectionCount === 1 ? '' : 's'} — spec values changed on import`,
            context: applied.docTitle,
            document_id: documentId,
          })),
        );
        if (actionErr) throw new Error(`propagateImportBatch.digest: ${actionErr.message}`);
        digestsCreated += sectionsByOwner.size;
      }
    }

    return { fieldsChanged: staleFieldIds.size, documentsTouched, blocksUpdated, reviewItemsCreated, digestsCreated };
  });
}
