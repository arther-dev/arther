'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { rateLimit } from '@arther/rate-limit';
import {
  buildFieldResolver,
  buildSectionPrompt,
  createAiGateway,
  generateDocument,
  mapGenerationContext,
  unitSymbolMap,
  type SectionPlan,
} from '@arther/ai-gateway';
import {
  addBriefReferences,
  addPlaceholderReferences,
  commitGeneration,
  createGenerationRun,
  createServiceClient,
  getBrandProfile,
  getDocument,
  getDocumentType,
  getEntityBrief,
  getGenerationRun,
  listRevisionBlockIds,
  listUnits,
  loadGenerationFields,
  recordAnalyticsEvent,
  setGenerationRunStatus,
  setGenerationSectionStatus,
  type BriefReferenceInput,
  type DocumentTypeDetail,
  type GenerationRunSectionRow,
  type PlaceholderReferenceInput,
} from '@arther/db';
import {
  isUuid,
  type BrandProfileId,
  type DocumentTypeId,
  type GenerationRunId,
  type GenerationRunSectionId,
  type ProductId,
  type UserId,
  type WorkspaceId,
} from '@arther/types';
import type { GenerateVariantsPayload } from '@arther/jobs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { authorizeAction } from '../../../../lib/authorize';
import { getSupabaseServer } from '../../../../lib/supabase/server';
import { toRunStatusView, type RunStatusView } from './run-status';

export interface GenerateFormState {
  error?: string;
}

/**
 * G2.8 — the live read for the generation-status surface. The client polls this
 * (and re-reads it on a Realtime push, once that lands) while a run is running.
 * Reads through the user session under RLS, so a run outside the caller's
 * workspace simply isn't visible. A lean, serializable projection of the run +
 * its sections in display order.
 */
export async function getRunStatusAction(runId: string): Promise<RunStatusView | null> {
  if (!z.string().uuid().safeParse(runId).success) return null;
  const supabase = await getSupabaseServer();
  if (!supabase) return null;
  const runData = await getGenerationRun(supabase, runId as GenerationRunId);
  if (!runData) return null;
  return toRunStatusView(runData);
}

const schema = z.object({
  productId: z.string().uuid(),
  documentTypeId: z.string().uuid(),
  brandProfileId: z.string().uuid().optional().or(z.literal('')),
});

/**
 * V.5 — hand the variant-set generation to the Trigger.dev durable runner. The
 * SDK is imported lazily and only used when `TRIGGER_SECRET_KEY` is present, so
 * keyless envs (CI/local) keep the run `queued` (degrades honestly) and never
 * pull the SDK at module load. Returns whether the task was actually enqueued.
 */
async function triggerVariantGeneration(payload: GenerateVariantsPayload): Promise<boolean> {
  if (!process.env.TRIGGER_SECRET_KEY) return false;
  try {
    const { tasks } = await import('@trigger.dev/sdk');
    await tasks.trigger('generate-variants', payload);
    return true;
  } catch (e) {
    console.error('[trigger] generate-variants failed', e);
    return false;
  }
}

/**
 * G2 — confirm pre-flight and generate. Authorizes `doc.generate`, creates the
 * run (service client, G1.4), then runs the generator inline when the gateway is
 * provisioned: per section it injects the mapped fields + brief + brand, asks
 * Claude for grounded blocks, resolves every token (zero-hallucination), and
 * commits the assembled tree atomically (0018). Without `ANTHROPIC_API_KEY` the
 * run stays `queued` and degrades honestly. Inline until G1.2 Trigger.dev.
 */
export async function createGenerationRunAction(
  _prev: GenerateFormState,
  formData: FormData,
): Promise<GenerateFormState> {
  const parsed = schema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: 'Pick a product and a Document Type.' };

  const auth = await authorizeAction(
    'doc.generate',
    'Viewers can’t generate documents — ask for an Editor seat.',
  );
  if ('error' in auth) return { error: auth.error };
  const { supabase, userId, workspace } = auth;

  // G8.5 — cap generations per member; each run is a multi-section paid AI call.
  const throttle = await rateLimit('generation', userId);
  if (!throttle.success) {
    return { error: `Too many generations in a short window — wait ${throttle.retryAfterSeconds}s and retry.` };
  }

  const type = await getDocumentType(supabase, parsed.data.documentTypeId as DocumentTypeId);
  if (!type || type.archived_at) return { error: 'That Document Type is unavailable.' };
  if (type.sections.length === 0) {
    return { error: 'That Document Type has no sections to generate yet.' };
  }

  const productId = parsed.data.productId as ProductId;
  const brandProfileId = parsed.data.brandProfileId || undefined;
  const scope = { workspaceId: workspace.id };
  const sectionScaffold = type.sections.map((section) => ({
    name: section.name,
    documentTypeSectionId: section.id,
    displayOrder: section.display_order,
  }));

  // V.5 — generate-per-variant + merge. When the author selected one or more
  // variants, fan out a generation per variant and merge deterministically into
  // ONE variant-aware document, on Trigger.dev's durable runner.
  const variantIds = formData.getAll('variantIds').map(String).filter(isUuid);
  if (variantIds.length > 0) {
    let variantRunId: string;
    try {
      const service = createServiceClient();
      const { run } = await createGenerationRun(service, scope, {
        productId,
        documentTypeId: parsed.data.documentTypeId as DocumentTypeId,
        brandProfileId,
        kind: 'variant_set',
        sections: sectionScaffold,
        requestedBy: userId,
      });
      variantRunId = run.id;
      const triggered = await triggerVariantGeneration({
        runId: run.id,
        workspaceId: workspace.id,
        productId,
        documentTypeId: parsed.data.documentTypeId,
        brandProfileId: brandProfileId ?? null,
        variantIds,
        requestedBy: userId,
      });
      // A triggered run flips to `running` so the status surface polls it; without
      // `TRIGGER_SECRET_KEY` it stays `queued` and degrades honestly (like the
      // gateway-absent inline path).
      if (triggered) {
        await setGenerationRunStatus(service, scope, run.id as GenerationRunId, { status: 'running' });
      }
    } catch {
      return { error: 'Could not start the variant generation.' };
    }
    redirect(
      `/specs/generate?product=${parsed.data.productId}&type=${parsed.data.documentTypeId}&run=${variantRunId}`,
    );
  }

  let runId: string;
  try {
    const service = createServiceClient();
    const { run, sections } = await createGenerationRun(service, scope, {
      productId,
      documentTypeId: parsed.data.documentTypeId as DocumentTypeId,
      brandProfileId,
      kind: 'document',
      sections: sectionScaffold,
      requestedBy: userId,
    });
    runId = run.id;

    const usage = { input: 0, output: 0 };
    const gateway = createAiGateway({
      apiKey: process.env.ANTHROPIC_API_KEY,
      onUsage: (u) => {
        usage.input += u.inputTokens;
        usage.output += u.outputTokens;
        console.info('[ai-gateway] generation', JSON.stringify(u));
      },
    });
    if (gateway.provisioned) {
      await runGenerationInline({
        supabase,
        service,
        gateway,
        usage,
        scope: scope as { workspaceId: WorkspaceId },
        runId: run.id as GenerationRunId,
        runSections: sections,
        type,
        productId,
        brandProfileId: brandProfileId as BrandProfileId | undefined,
        requestedBy: userId,
      });
    }
  } catch (err) {
    return { error: err instanceof Error && err.name === 'EnvNotProvisionedError' ? 'Not configured in this environment yet.' : 'Could not generate the document.' };
  }

  redirect(
    `/specs/generate?product=${parsed.data.productId}&type=${parsed.data.documentTypeId}&run=${runId}`,
  );
}

/**
 * Run a queued run to a committed Draft (or partial/failed), inline. Section
 * statuses stream into `generation_run_sections` via the hooks; the assembled
 * blocks commit atomically at the end. Failures here flip the run to `failed`
 * rather than throwing past the action.
 */
async function runGenerationInline(ctx: {
  supabase: SupabaseClient;
  service: SupabaseClient;
  gateway: ReturnType<typeof createAiGateway>;
  usage: { input: number; output: number };
  scope: { workspaceId: WorkspaceId };
  runId: GenerationRunId;
  runSections: GenerationRunSectionRow[];
  type: DocumentTypeDetail;
  productId: ProductId;
  brandProfileId?: BrandProfileId;
  requestedBy: UserId;
}): Promise<void> {
  const { supabase, service, gateway, usage, scope, runId, runSections, type, productId, brandProfileId, requestedBy } = ctx;

  try {
    await setGenerationRunStatus(service, scope, runId, { status: 'running' });

    const [product, fields, units, brief] = await Promise.all([
      supabase.from('products').select('name').eq('id', productId).maybeSingle(),
      loadGenerationFields(supabase, productId),
      listUnits(supabase, scope.workspaceId),
      getEntityBrief(supabase, 'product', productId),
    ]);
    const productName = (product.data?.name as string) ?? 'Product';
    const brand = brandProfileId ? await getBrandProfile(supabase, brandProfileId) : null;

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
      return;
    }

    const documentId = await commitGeneration(service, scope, {
      runId,
      title: `${productName} — ${type.name}`,
      blocks: result.blocks,
    });
    await setGenerationRunStatus(service, scope, runId, {
      status: result.status === 'partial' ? 'partial' : 'succeeded',
      inputTokens: usage.input,
      outputTokens: usage.output,
    });

    // G7.3 + G2.7 spines — record block→brief references and placeholder→brief
    // references (best-effort; never fails the generation). Committed blocks load
    // in the same order as result.blocks (commit inserts by array index), so the
    // revision's narrow id list maps index → block id without loading the full
    // tree; we track the current section header for the placeholder's
    // section_name, and each reference table lands in one bulk insert.
    try {
      const doc = await getDocument(service, documentId);
      const committedIds = doc?.current_revision_id
        ? await listRevisionBlockIds(service, doc.current_revision_id)
        : [];
      const fragmentContent = new Map(brief.fragments.map((fr) => [fr.key, fr.content]));
      const briefRefs: BriefReferenceInput[] = [];
      const placeholderRefs: PlaceholderReferenceInput[] = [];
      let currentSection: string | undefined;
      for (let i = 0; i < result.blocks.length && i < committedIds.length; i += 1) {
        const rb = result.blocks[i]!;
        if (rb.content.type === 'section_header') currentSection = rb.content.title;

        if (brief.briefId && rb.briefKey && fragmentContent.has(rb.briefKey)) {
          briefRefs.push({
            workspaceId: scope.workspaceId,
            documentId,
            blockId: committedIds[i]!,
            briefId: brief.briefId,
            fragmentKey: rb.briefKey,
            contentSnapshot: fragmentContent.get(rb.briefKey) ?? undefined,
          });
        }
        if (rb.placeholderBriefKey) {
          placeholderRefs.push({
            workspaceId: scope.workspaceId,
            documentId,
            blockId: committedIds[i]!,
            entityType: 'product',
            entityId: productId,
            fragmentKey: rb.placeholderBriefKey,
            sectionName: currentSection,
          });
        }
      }
      await addBriefReferences(service, briefRefs);
      await addPlaceholderReferences(service, placeholderRefs);
    } catch (e) {
      console.error('[refs] writing block_brief / placeholder references failed', e);
    }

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
  } catch {
    await setGenerationRunStatus(service, scope, runId, {
      status: 'failed',
      error: 'Generation failed — see logs.',
    }).catch(() => {});
  }
}
