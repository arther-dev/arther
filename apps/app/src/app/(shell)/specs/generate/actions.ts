'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { rateLimit } from '@arther/rate-limit';
import { createAiGateway, generateSection, placeholderBlock, sectionHeaderBlock } from '@arther/ai-gateway';
import {
  createGenerationRun,
  createServiceClient,
  getDocumentType,
  getGenerationRun,
  insertBlocks,
  loadDocumentTree,
  reorderBlocks,
  setGenerationRunStatus,
  setGenerationSectionStatus,
} from '@arther/db';
import {
  attributeSections,
  isUuid,
  type BlockId,
  type BrandProfileId,
  type DocumentTypeId,
  type GenerationCommitBlock,
  type GenerationRunId,
  type ProductId,
  type WorkspaceId,
} from '@arther/types';
import type { GenerateDocumentPayload, GenerateVariantsPayload } from '@arther/jobs';
import {
  buildRunSectionPlan,
  loadGenerationPromptContext,
  runDocumentGeneration,
} from '@arther/jobs/generation-runner';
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
 * G1.2 — hand the single-document generation to the Trigger.dev durable runner,
 * same lazy-SDK idiom as `triggerVariantGeneration`. Returns whether the task
 * was actually enqueued; a `false` means the caller should fall back to the
 * inline shared runner (keyless CI/local) or leave the run `queued`.
 */
async function triggerDocumentGeneration(payload: GenerateDocumentPayload): Promise<boolean> {
  if (!process.env.TRIGGER_SECRET_KEY) return false;
  try {
    const { tasks } = await import('@trigger.dev/sdk');
    await tasks.trigger('generate-document', payload);
    return true;
  } catch (e) {
    console.error('[trigger] generate-document failed', e);
    return false;
  }
}

/**
 * G2 — confirm pre-flight and generate. Authorizes `doc.generate`, creates the
 * run (service client, G1.4), then hands it to the Trigger.dev durable
 * `generate-document` task when `TRIGGER_SECRET_KEY` is present (G1.2) and
 * redirects to the status page immediately. Without the key it runs the shared
 * runner inline (CI/local fallback): per section it injects the mapped fields +
 * brief + brand, asks Claude for grounded blocks, resolves every token
 * (zero-hallucination), and commits the assembled tree atomically (0018).
 * Without `ANTHROPIC_API_KEY` the run stays `queued` and degrades honestly.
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

    // G1.2 — durable-first. Enqueued runs flip to `running` so the status
    // surface polls them; the redirect below lands immediately, and the task
    // does the work on Trigger.dev's compute.
    const triggered = await triggerDocumentGeneration({
      runId: run.id,
      workspaceId: workspace.id,
      productId,
      documentTypeId: parsed.data.documentTypeId,
      brandProfileId: brandProfileId ?? null,
      requestedBy: userId,
    });
    if (triggered) {
      await setGenerationRunStatus(service, scope, run.id as GenerationRunId, { status: 'running' });
    } else {
      // Keyless fallback (CI/local): the same shared runner, inline. Reads go
      // through the user-JWT client so RLS stays active; without
      // `ANTHROPIC_API_KEY` the run stays `queued` and degrades honestly.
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
        await runDocumentGeneration({
          reads: supabase,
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
    }
  } catch (err) {
    return { error: err instanceof Error && err.name === 'EnvNotProvisionedError' ? 'Not configured in this environment yet.' : 'Could not generate the document.' };
  }

  redirect(
    `/specs/generate?product=${parsed.data.productId}&type=${parsed.data.documentTypeId}&run=${runId}`,
  );
}

export interface RetrySectionResult {
  ok: boolean;
  error?: string;
  /** The refreshed run view after the attempt (set on success AND failure). */
  view?: RunStatusView | null;
}

/**
 * G2.6 — retry ONE failed section of a `partial` run. Rebuilds the section's
 * context exactly as the runner does (`loadGenerationPromptContext` +
 * `buildRunSectionPlan` — the same DocumentTypeSection contract, brief material,
 * brand and quality notes), runs the single-section generation path through the
 * same zero-hallucination gate, then splices the section's blocks into the
 * committed Draft: right after the section's own committed header when the
 * partial run left one (placeholders), otherwise after the last block of the
 * nearest preceding committed section (header + placeholders included). Spec /
 * brief / placeholder references are written the same rows the commit RPC
 * writes. Bumps `generation_run_sections.attempt`; when every section has now
 * succeeded, the run flips `partial` → `succeeded`.
 */
export async function retrySectionAction(runId: string, sectionId: string): Promise<RetrySectionResult> {
  if (!z.string().uuid().safeParse(runId).success || !z.string().uuid().safeParse(sectionId).success) {
    return { ok: false, error: 'Invalid request.' };
  }
  const auth = await authorizeAction(
    'doc.generate',
    'Viewers can’t generate documents — ask for an Editor seat.',
  );
  if ('error' in auth) return { ok: false, error: auth.error };
  const { supabase, userId, workspace } = auth;

  // G8.5 — a retry is a paid AI call; share the per-member generation budget.
  const throttle = await rateLimit('generation', userId);
  if (!throttle.success) {
    return { ok: false, error: `Too many generations in a short window — wait ${throttle.retryAfterSeconds}s and retry.` };
  }

  const runData = await getGenerationRun(supabase, runId as GenerationRunId);
  if (!runData || runData.run.workspace_id !== workspace.id) {
    return { ok: false, error: 'That run isn’t visible.' };
  }
  const { run } = runData;
  const section = runData.sections.find((s) => s.id === sectionId);
  if (!section) return { ok: false, error: 'That section isn’t part of this run.' };
  if (run.status !== 'partial' || !run.document_id || section.status !== 'failed') {
    return { ok: false, error: 'Only failed sections of a partial run can be retried.' };
  }

  const [type, tree] = await Promise.all([
    getDocumentType(supabase, run.document_type_id),
    loadDocumentTree(supabase, run.document_id),
  ]);
  if (!type) return { ok: false, error: 'That Document Type is unavailable.' };
  if (!tree) return { ok: false, error: 'The committed draft could not be loaded.' };
  if (tree.revision.state !== 'draft') {
    return { ok: false, error: `This document is in ${tree.revision.state} — bring it back to Draft to retry a section.` };
  }

  const usage = { input: 0, output: 0 };
  const gateway = createAiGateway({
    apiKey: process.env.ANTHROPIC_API_KEY,
    onUsage: (u) => {
      usage.input += u.inputTokens;
      usage.output += u.outputTokens;
      console.info('[ai-gateway] generation', JSON.stringify(u));
    },
  });
  if (!gateway.provisioned) return { ok: false, error: 'Not configured in this environment yet.' };

  const scope = { workspaceId: workspace.id };
  try {
    const service = createServiceClient();
    const promptCtx = await loadGenerationPromptContext(supabase, {
      workspaceId: workspace.id,
      productId: run.product_id,
      brandProfileId: run.brand_profile_id ?? undefined,
      type,
    });
    const plan = buildRunSectionPlan(promptCtx, type, section);

    await setGenerationSectionStatus(service, scope, section.id, {
      status: 'running',
      attempt: section.attempt + 1,
      error: null,
    });
    const outcome = await generateSection(gateway, plan, promptCtx.resolve);
    if (outcome.status !== 'succeeded') {
      await setGenerationSectionStatus(service, scope, section.id, {
        status: 'failed',
        error: outcome.error ?? 'generation failed',
        inputTokens: section.input_tokens + usage.input,
        outputTokens: section.output_tokens + usage.output,
      });
      return {
        ok: false,
        error: outcome.error ?? 'The section failed again.',
        view: await getRunStatusAction(runId),
      };
    }

    // Where the section belongs in the committed Draft. A failed section with
    // missing required brief keys still committed its header + placeholders, so
    // prose slots in right after that header; otherwise the whole section
    // (header, prose, placeholders) lands after the last block of the nearest
    // preceding committed section (the run's display order).
    const headerIndex = tree.blocks.findIndex(
      (b) => b.content.type === 'section_header' && b.content.title === section.name,
    );
    const newBlocks: GenerationCommitBlock[] = [];
    let insertAfterIndex: number;
    if (headerIndex >= 0) {
      insertAfterIndex = headerIndex;
      newBlocks.push(...outcome.blocks);
    } else {
      const sectionByBlock = attributeSections(
        tree.blocks.map((b) => ({ id: b.id as string, content: b.content })),
      );
      const lastIndexBySection = new Map<string, number>();
      tree.blocks.forEach((b, i) => lastIndexBySection.set(sectionByBlock.get(b.id) ?? '', i));
      insertAfterIndex = -1; // no preceding section committed → start of the document
      for (const rs of runData.sections) {
        if (rs.display_order >= section.display_order) continue;
        const last = lastIndexBySection.get(rs.name);
        if (last !== undefined && last > insertAfterIndex) insertAfterIndex = last;
      }
      newBlocks.push(
        sectionHeaderBlock(section.name),
        ...outcome.blocks,
        ...(plan.missingBriefKeys ?? []).map(placeholderBlock),
      );
    }

    const existingIds = tree.blocks.map((b) => b.id as string);
    const inserted = await insertBlocks(supabase, {
      workspaceId: workspace.id,
      documentId: run.document_id,
      revisionId: tree.revision.id,
      userId,
      blocks: newBlocks.map((b, i) => ({
        type: b.type,
        source: b.source,
        content: b.content,
        degradation: b.degradation,
        textContent: b.textContent ?? null,
        displayOrder: existingIds.length + i,
      })),
    });
    const orderedIds = [...existingIds];
    orderedIds.splice(insertAfterIndex + 1, 0, ...inserted.map((b) => b.id as string));
    await reorderBlocks(supabase, orderedIds as BlockId[], userId);

    // The tracking spine, same row shapes the 0032 commit RPC writes: spec refs
    // re-anchored to current versions, brief refs with a content snapshot, and
    // product-scoped placeholder refs (G2.7 stays product-scoped).
    const specRefRows: Record<string, unknown>[] = [];
    const briefRefRows: Record<string, unknown>[] = [];
    const placeholderRows: Record<string, unknown>[] = [];
    inserted.forEach((row, i) => {
      const src = newBlocks[i]!;
      for (const ref of src.specRefs ?? []) {
        const versionId = promptCtx.versionByField.get(ref.fieldId);
        if (!versionId) continue; // can't happen post-gate; never write an unanchored ref
        specRefRows.push({
          workspace_id: workspace.id,
          block_id: row.id,
          document_id: run.document_id,
          field_id: ref.fieldId,
          field_version_id: versionId,
          reference_type: 'generated',
        });
      }
      const fragment = src.briefKey ? promptCtx.fragmentByLabel.get(src.briefKey) : undefined;
      if (fragment) {
        briefRefRows.push({
          workspace_id: workspace.id,
          block_id: row.id,
          document_id: run.document_id,
          brief_id: fragment.briefId,
          fragment_key: fragment.fragmentKey,
          content_snapshot: fragment.content,
        });
      }
      if (src.placeholderBriefKey) {
        placeholderRows.push({
          workspace_id: workspace.id,
          block_id: row.id,
          document_id: run.document_id,
          entity_type: 'product',
          entity_id: run.product_id,
          fragment_key: src.placeholderBriefKey,
          section_name: section.name,
        });
      }
    });
    await Promise.all(
      (
        [
          ['block_spec_references', specRefRows],
          ['block_brief_references', briefRefRows],
          ['placeholder_brief_references', placeholderRows],
        ] as const
      ).map(async ([table, rows]) => {
        if (rows.length === 0) return;
        const { error } = await supabase.from(table).insert(rows);
        if (error) throw new Error(`retrySection(${table}): ${error.message}`);
      }),
    );

    await setGenerationSectionStatus(service, scope, section.id, {
      status: 'succeeded',
      error: null,
      producedBlockIds: inserted.map((b) => b.id),
      inputTokens: section.input_tokens + usage.input,
      outputTokens: section.output_tokens + usage.output,
    });
    // Every section home → the run graduates from partial (G2.6).
    if (runData.sections.every((s) => s.id === section.id || s.status === 'succeeded')) {
      await setGenerationRunStatus(service, scope, run.id, {
        status: 'succeeded',
        inputTokens: run.input_tokens + usage.input,
        outputTokens: run.output_tokens + usage.output,
      });
    }
    return { ok: true, view: await getRunStatusAction(runId) };
  } catch (err) {
    try {
      await setGenerationSectionStatus(createServiceClient(), scope, section.id, {
        status: 'failed',
        error: 'Retry failed — see logs.',
      });
    } catch {
      // keyless env / double failure — the run view below still reflects reality
    }
    return {
      ok: false,
      error:
        err instanceof Error && err.name === 'EnvNotProvisionedError'
          ? 'Not configured in this environment yet.'
          : 'Could not retry the section.',
      view: await getRunStatusAction(runId).catch(() => null),
    };
  }
}
