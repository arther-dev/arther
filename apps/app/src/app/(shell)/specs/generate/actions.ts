'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';
import { rateLimit } from '@arther/rate-limit';
import { createAiGateway } from '@arther/ai-gateway';
import {
  createGenerationRun,
  createServiceClient,
  getDocumentType,
  getGenerationRun,
  setGenerationRunStatus,
} from '@arther/db';
import {
  isUuid,
  type BrandProfileId,
  type DocumentTypeId,
  type GenerationRunId,
  type ProductId,
  type WorkspaceId,
} from '@arther/types';
import type { GenerateDocumentPayload, GenerateVariantsPayload } from '@arther/jobs';
import { runDocumentGeneration } from '@arther/jobs/generation-runner';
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
