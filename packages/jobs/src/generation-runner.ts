import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildFieldResolver,
  buildSectionPrompt,
  generateDocument,
  mapGenerationContext,
  unitSymbolMap,
  type AiGateway,
  type PromptField,
  type SectionPlan,
} from '@arther/ai-gateway';
import {
  commitGeneration,
  getBrandProfile,
  getEntityBrief,
  getQualityStandard,
  listUnits,
  loadGenerationFields,
  recordAnalyticsEvent,
  setGenerationRunStatus,
  setGenerationSectionStatus,
  type DocumentTypeDetail,
  type GenerationRunSectionRow,
} from '@arther/db';
import {
  formatQualityNotes,
  mergeQualityConstraints,
  type BrandProfileId,
  type FieldResolver,
  type GenerationRunId,
  type GenerationRunSectionId,
  type ProductId,
  type UserId,
  type WorkspaceId,
} from '@arther/types';

/**
 * G1.2 — the single-document generation runner, shared by the `generate-document`
 * Trigger.dev task (durable path) and the app's inline fallback (keyless
 * CI/local). This module MUST NOT import '@trigger.dev/sdk' — the app bundles it
 * via the `@arther/jobs/generation-runner` subpath, and the SDK belongs to the
 * task runtime only (IMPLEMENTATION_PLAN.md §7.7).
 *
 * Clients are parameterized: `reads` is the context-loading client — the app
 * passes the user-JWT client so RLS stays active on the inline path; the task
 * passes the service client (the async plane has no auth.uid(), same as
 * generate-variants). `service` does the run/section status writes and the
 * commit, both paths alike.
 */
export interface GenerationRunnerContext {
  /** Context loads (product, fields, units, briefs, brand, quality). */
  reads: SupabaseClient;
  /** Run/section status writes + the atomic commit. */
  service: SupabaseClient;
  gateway: AiGateway;
  usage: { input: number; output: number };
  scope: { workspaceId: WorkspaceId };
  runId: GenerationRunId;
  runSections: GenerationRunSectionRow[];
  type: DocumentTypeDetail;
  productId: ProductId;
  brandProfileId?: BrandProfileId;
  requestedBy: UserId;
}

/** A brief fragment as it appears in the prompt, mapped back to its stored row. */
export interface PromptBriefFragment {
  briefId: string;
  fragmentKey: string;
  content: string;
}

/**
 * Everything document-stable a section prompt draws on — shared by the full run
 * and the section-retry path (G2.6) so the two can never drift.
 */
export interface GenerationPromptContext {
  productName: string;
  /** The zero-hallucination gate: field_id → current version (citable fields only). */
  resolve: FieldResolver;
  /** Every field, formatted; plans filter per section category. */
  promptFields: PromptField[];
  /** Field id → current version id — re-anchors emitted spec refs. */
  versionByField: Map<string, string>;
  /** Prompt brief material: product fragments first (raw keys), then component
   *  fragments labeled "«Component» — «key»" (G2.2 / the G0.6 graph mirror). */
  briefFragments: { key: string; content: string }[];
  /** Prompt label → the stored fragment (its own brief id), for brief-ref attribution. */
  fragmentByLabel: Map<string, PromptBriefFragment>;
  /** PRODUCT brief keys with real content — the G2.7 placeholder gate stays
   *  product-scoped; component briefs are additive context only. */
  populatedBriefKeys: Set<string>;
  brandVoice: string[];
  toneNotes: string | null;
  /** G0.5/G2.2 — the type's Quality Standard + per-section overrides, formatted.
   *  One document-stable list (overrides labeled by section) so the system
   *  prompt stays byte-identical across sections and caching engages (G8.5). */
  qualityNotes: string[];
}

/**
 * Load the document-stable generation context: product name, the spec graph
 * (fields + units), the product brief AND every attached component's brief
 * (G2.2 — the ids are already in the field rows), the brand profile, and the
 * type's Quality Standard merged with its sections' `quality_overrides`.
 */
export async function loadGenerationPromptContext(
  reads: SupabaseClient,
  input: {
    workspaceId: WorkspaceId;
    productId: ProductId;
    brandProfileId?: BrandProfileId;
    type: DocumentTypeDetail;
  },
): Promise<GenerationPromptContext> {
  const { workspaceId, productId, brandProfileId, type } = input;
  const [product, fields, units, brief, brand, standard] = await Promise.all([
    reads.from('products').select('name').eq('id', productId).maybeSingle(),
    loadGenerationFields(reads, productId),
    listUnits(reads, workspaceId),
    getEntityBrief(reads, 'product', productId),
    brandProfileId ? getBrandProfile(reads, brandProfileId) : Promise.resolve(null),
    type.quality_standard_id
      ? getQualityStandard(reads, type.quality_standard_id)
      : Promise.resolve(null),
  ]);

  // G2.2 — component briefs feed generation too (the G0.6 graph mirror exists
  // precisely for this): one brief read per distinct attached component, in
  // parallel. Their populated fragments merge in as labeled, additive context;
  // the product brief stays primary.
  const componentNames = new Map<string, string>();
  for (const f of fields) {
    if (f.owner === 'component' && f.component_id) {
      componentNames.set(f.component_id, f.component_name ?? 'Component');
    }
  }
  const componentBriefs = await Promise.all(
    [...componentNames.keys()].map(async (componentId) => ({
      componentId,
      brief: await getEntityBrief(reads, 'component', componentId),
    })),
  );

  const { resolverEntries, promptFields, versionByField } = mapGenerationContext(
    fields,
    unitSymbolMap(units),
    productId,
  );

  const briefFragments: { key: string; content: string }[] = [];
  const fragmentByLabel = new Map<string, PromptBriefFragment>();
  for (const fr of brief.fragments) {
    briefFragments.push({ key: fr.key, content: fr.content });
    if (brief.briefId) {
      fragmentByLabel.set(fr.key, { briefId: brief.briefId, fragmentKey: fr.key, content: fr.content });
    }
  }
  for (const { componentId, brief: cb } of componentBriefs) {
    if (!cb.briefId) continue;
    for (const fr of cb.fragments) {
      if (!fr.content.trim()) continue;
      const label = `${componentNames.get(componentId)} — ${fr.key}`;
      briefFragments.push({ key: label, content: fr.content });
      fragmentByLabel.set(label, { briefId: cb.briefId, fragmentKey: fr.key, content: fr.content });
    }
  }

  return {
    productName: (product.data?.name as string) ?? 'Product',
    resolve: buildFieldResolver(resolverEntries),
    promptFields,
    versionByField,
    briefFragments,
    fragmentByLabel,
    // G2.7 — PRODUCT brief keys with real content; a required key absent from
    // this set becomes a placeholder block (component briefs don't participate).
    populatedBriefKeys: new Set(
      brief.fragments.filter((fr) => fr.content.trim().length > 0).map((fr) => fr.key),
    ),
    brandVoice: brand?.voice_descriptors ?? [],
    toneNotes: brand?.tone_notes ?? null,
    qualityNotes: formatQualityNotes(
      mergeQualityConstraints(
        standard?.constraints ?? [],
        type.sections.map((s) => ({ sectionName: s.name, constraints: s.quality_overrides })),
      ),
    ),
  };
}

/**
 * Build one run section's `SectionPlan` from the shared context — the ONE place
 * the DocumentTypeSection contract (category filter, required brief keys,
 * quality notes) is applied, used by the full run and the retry action alike.
 */
export function buildRunSectionPlan(
  promptCtx: GenerationPromptContext,
  type: DocumentTypeDetail,
  runSection: Pick<GenerationRunSectionRow, 'id' | 'name' | 'document_type_section_id'>,
): SectionPlan {
  const dts = runSection.document_type_section_id
    ? type.sections.find((s) => s.id === runSection.document_type_section_id)
    : undefined;
  const categories = new Set(dts?.spec_field_categories ?? []);
  const missingBriefKeys = dts?.brief_required
    ? (dts.brief_fragment_keys ?? []).filter((k) => !promptCtx.populatedBriefKeys.has(k))
    : [];
  return {
    sectionId: runSection.id,
    name: runSection.name,
    prompt: buildSectionPrompt({
      documentTypeName: type.name,
      productName: promptCtx.productName,
      sectionName: runSection.name,
      fields: promptCtx.promptFields.filter((f) => categories.has(f.category)),
      briefFragments: promptCtx.briefFragments,
      brandVoice: promptCtx.brandVoice,
      toneNotes: promptCtx.toneNotes,
      qualityNotes: promptCtx.qualityNotes,
    }),
    missingBriefKeys,
  };
}

/**
 * Run a queued run to a committed Draft (or partial/failed). Section statuses
 * stream into `generation_run_sections` via the hooks; the assembled blocks
 * commit atomically at the end. Failures flip the run to `failed` rather than
 * throwing past the caller. Returns the run's terminal status.
 */
export async function runDocumentGeneration(
  ctx: GenerationRunnerContext,
): Promise<'succeeded' | 'partial' | 'failed'> {
  const { reads, service, gateway, usage, scope, runId, runSections, type, productId, brandProfileId, requestedBy } = ctx;

  try {
    await setGenerationRunStatus(service, scope, runId, { status: 'running' });

    const promptCtx = await loadGenerationPromptContext(reads, {
      workspaceId: scope.workspaceId,
      productId,
      brandProfileId,
      type,
    });
    const plans: SectionPlan[] = runSections.map((rs) => buildRunSectionPlan(promptCtx, type, rs));
    const attemptById = new Map(runSections.map((rs) => [rs.id as string, rs.attempt]));

    const result = await generateDocument({
      gateway,
      resolve: promptCtx.resolve,
      sections: plans,
      // G2.6 — each generation pass is an attempt; the retry action keeps counting.
      onSectionStart: (sectionId) =>
        setGenerationSectionStatus(service, scope, sectionId as GenerationRunSectionId, {
          status: 'running',
          attempt: (attemptById.get(sectionId) ?? 0) + 1,
        }),
      onSectionDone: (o) =>
        setGenerationSectionStatus(service, scope, o.sectionId as GenerationRunSectionId, {
          status: o.status,
          error: o.error ?? null,
        }),
    });

    if (result.blocks.length === 0) {
      await setGenerationRunStatus(service, scope, runId, {
        status: 'failed',
        error: 'No sections generated successfully.',
        inputTokens: usage.input,
        outputTokens: usage.output,
      });
      return 'failed';
    }

    // G7.3 + G2.7 spines — attach the block→brief and placeholder→brief
    // references to the commit payload so the 0032 RPC writes them in the SAME
    // transaction as the blocks (no more best-effort post-commit index zip).
    // A brief_key is the fragment's prompt heading, so component-brief blocks
    // attribute to the component's own brief row.
    let currentSection: string | null = null;
    const commitBlocks = result.blocks.map((rb) => {
      if (rb.content.type === 'section_header') currentSection = rb.content.title;
      const fragment = rb.briefKey ? promptCtx.fragmentByLabel.get(rb.briefKey) : undefined;
      return {
        ...rb,
        briefRef: fragment
          ? {
              briefId: fragment.briefId,
              fragmentKey: fragment.fragmentKey,
              contentSnapshot: fragment.content,
            }
          : null,
        placeholderRef: rb.placeholderBriefKey
          ? {
              entityType: 'product' as const,
              entityId: productId,
              fragmentKey: rb.placeholderBriefKey,
              sectionName: currentSection,
            }
          : null,
      };
    });

    const { documentId } = await commitGeneration(service, scope, {
      runId,
      title: `${promptCtx.productName} — ${type.name}`,
      blocks: commitBlocks,
    });
    const finalStatus = result.status === 'partial' ? 'partial' : 'succeeded';
    await setGenerationRunStatus(service, scope, runId, {
      status: finalStatus,
      inputTokens: usage.input,
      outputTokens: usage.output,
    });

    // G8.2 — metering hook (best-effort; never fails the generation).
    try {
      await recordAnalyticsEvent(service, scope, {
        eventType: 'document_generated',
        actorUserId: requestedBy,
        documentId,
        payload: {
          runId,
          productId,
          documentTypeId: type.id,
          status: result.status,
          inputTokens: usage.input,
          outputTokens: usage.output,
        },
      });
    } catch (e) {
      console.error('[analytics] document_generated failed', e);
    }
    return finalStatus;
  } catch {
    await setGenerationRunStatus(service, scope, runId, {
      status: 'failed',
      error: 'Generation failed — see logs.',
    }).catch(() => {});
    return 'failed';
  }
}
