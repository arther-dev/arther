import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildFieldResolver,
  buildSectionPrompt,
  generateDocument,
  mapGenerationContext,
  unitSymbolMap,
  type AiGateway,
  type SectionPlan,
} from '@arther/ai-gateway';
import {
  commitGeneration,
  getBrandProfile,
  getEntityBrief,
  listUnits,
  loadGenerationFields,
  recordAnalyticsEvent,
  setGenerationRunStatus,
  setGenerationSectionStatus,
  type DocumentTypeDetail,
  type GenerationRunSectionRow,
} from '@arther/db';
import type {
  BrandProfileId,
  GenerationRunId,
  GenerationRunSectionId,
  ProductId,
  UserId,
  WorkspaceId,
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
  /** Context loads (product, fields, units, brief, brand). */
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

    const [product, fields, units, brief] = await Promise.all([
      reads.from('products').select('name').eq('id', productId).maybeSingle(),
      loadGenerationFields(reads, productId),
      listUnits(reads, scope.workspaceId),
      getEntityBrief(reads, 'product', productId),
    ]);
    const productName = (product.data?.name as string) ?? 'Product';
    const brand = brandProfileId ? await getBrandProfile(reads, brandProfileId) : null;

    const { resolverEntries, promptFields: allPromptFields } = mapGenerationContext(
      fields,
      unitSymbolMap(units),
      productId,
    );
    const resolve = buildFieldResolver(resolverEntries);

    const sectionById = new Map(type.sections.map((s) => [s.id, s]));
    const briefFragments = brief.fragments.map((fr) => ({ key: fr.key, content: fr.content }));
    // G2.7 — brief keys with real content; a required key absent from this set
    // becomes a placeholder block.
    const populatedBriefKeys = new Set(
      brief.fragments.filter((fr) => fr.content.trim().length > 0).map((fr) => fr.key),
    );
    const plans: SectionPlan[] = runSections.map((rs) => {
      const dts = rs.document_type_section_id ? sectionById.get(rs.document_type_section_id) : undefined;
      const categories = new Set(dts?.spec_field_categories ?? []);
      const missingBriefKeys = dts?.brief_required
        ? (dts.brief_fragment_keys ?? []).filter((k) => !populatedBriefKeys.has(k))
        : [];
      const promptFields = allPromptFields.filter((f) => categories.has(f.category));
      return {
        sectionId: rs.id,
        name: rs.name,
        prompt: buildSectionPrompt({
          documentTypeName: type.name,
          productName,
          sectionName: rs.name,
          fields: promptFields,
          briefFragments,
          brandVoice: brand?.voice_descriptors ?? [],
          toneNotes: brand?.tone_notes ?? null,
        }),
        missingBriefKeys,
      };
    });

    const result = await generateDocument({
      gateway,
      resolve,
      sections: plans,
      onSectionStart: (sectionId) =>
        setGenerationSectionStatus(service, scope, sectionId as GenerationRunSectionId, {
          status: 'running',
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
    const fragmentContent = new Map(brief.fragments.map((fr) => [fr.key, fr.content]));
    let currentSection: string | null = null;
    const commitBlocks = result.blocks.map((rb) => {
      if (rb.content.type === 'section_header') currentSection = rb.content.title;
      return {
        ...rb,
        briefRef:
          brief.briefId && rb.briefKey && fragmentContent.has(rb.briefKey)
            ? {
                briefId: brief.briefId,
                fragmentKey: rb.briefKey,
                contentSnapshot: fragmentContent.get(rb.briefKey) ?? null,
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
      title: `${productName} — ${type.name}`,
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
