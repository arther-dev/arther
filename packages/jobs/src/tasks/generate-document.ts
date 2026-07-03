import { task } from '@trigger.dev/sdk';
import { createAiGateway } from '@arther/ai-gateway';
import {
  createServiceClient,
  getDocumentType,
  getGenerationRun,
  setGenerationRunStatus,
} from '@arther/db';
import type {
  BrandProfileId,
  DocumentTypeId,
  GenerationRunId,
  ProductId,
  UserId,
  WorkspaceId,
} from '@arther/types';
import { runDocumentGeneration } from '../generation-runner';

/**
 * G1.2 — single-document generation (G2) as a durable Trigger.dev task. The app
 * authorizes + creates the `document` run (with its section scaffold), then
 * triggers this; it runs on Trigger.dev's compute (long timeout + retries, never
 * the Vercel request budget). The actual work is the shared runner
 * (`../generation-runner`), which the app also uses as its inline fallback when
 * `TRIGGER_SECRET_KEY` is absent — here both the reads and the writes use the
 * service client (the async plane has no auth.uid(), same as generate-variants).
 */
export interface GenerateDocumentPayload {
  runId: string;
  workspaceId: string;
  productId: string;
  documentTypeId: string;
  brandProfileId?: string | null;
  requestedBy: string;
}

export interface GenerateDocumentResult {
  status: 'succeeded' | 'partial' | 'failed';
}

export const generateDocumentTask = task({
  id: 'generate-document',
  run: async (payload: GenerateDocumentPayload): Promise<GenerateDocumentResult> => {
    const service = createServiceClient();
    const scope = { workspaceId: payload.workspaceId as WorkspaceId };
    const runId = payload.runId as GenerationRunId;

    try {
      const usage = { input: 0, output: 0 };
      const gateway = createAiGateway({
        apiKey: process.env.ANTHROPIC_API_KEY,
        onUsage: (u) => {
          usage.input += u.inputTokens;
          usage.output += u.outputTokens;
          console.info('[ai-gateway] generation', JSON.stringify(u));
        },
      });
      if (!gateway.provisioned) {
        await setGenerationRunStatus(service, scope, runId, {
          status: 'failed',
          error: 'AI generation isn’t provisioned in this environment.',
        });
        return { status: 'failed' };
      }

      const type = await getDocumentType(service, payload.documentTypeId as DocumentTypeId);
      if (!type || type.archived_at || type.sections.length === 0) {
        await setGenerationRunStatus(service, scope, runId, {
          status: 'failed',
          error: 'The Document Type is unavailable or has no sections.',
        });
        return { status: 'failed' };
      }

      // The app created the run's section scaffold with the run (G1.4).
      const runData = await getGenerationRun(service, runId);
      if (!runData) {
        return { status: 'failed' };
      }

      const status = await runDocumentGeneration({
        reads: service,
        service,
        gateway,
        usage,
        scope,
        runId,
        runSections: runData.sections,
        type,
        productId: payload.productId as ProductId,
        brandProfileId: (payload.brandProfileId ?? undefined) as BrandProfileId | undefined,
        requestedBy: payload.requestedBy as UserId,
      });
      return { status };
    } catch (err) {
      await setGenerationRunStatus(service, scope, runId, {
        status: 'failed',
        error: err instanceof Error ? err.message : 'Generation failed.',
      }).catch(() => {});
      return { status: 'failed' };
    }
  },
});
