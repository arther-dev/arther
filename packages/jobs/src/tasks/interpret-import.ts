import { task } from '@trigger.dev/sdk';
import { createServiceClient, updateImportSession } from '@arther/db';
import type { ProductId, UserId, WorkspaceId } from '@arther/types';
import {
  loadWorkspaceCategories,
  runImportInterpretationFromStorage,
  type ImportInterpretationStatus,
} from '../import-runner';

/**
 * F7.2 / ADR-006 — spreadsheet-import interpretation as a durable Trigger.dev
 * task ("long imports run as a durable job"). The app uploads the file, creates
 * the session, stores the raw bytes in the `spec-imports` bucket, then triggers
 * this (recording the run handle in `import_sessions.trigger_run_id`) and
 * redirects immediately — the session page shows the 'interpreting' state and
 * survives refresh (F7.7). The actual work is the shared runner
 * (`../import-runner`), which the app also uses as its inline fallback when
 * `TRIGGER_SECRET_KEY` is absent or the storage upload didn't land. Here both
 * the reads and the writes use the service client (the async plane has no
 * auth.uid(), same as generate-document); categories come from the workspace's
 * `spec_categories` rows. A missing gateway key or storage object fails the
 * session honestly inside the runner.
 */
export interface InterpretImportPayload {
  sessionId: string;
  workspaceId: string;
  targetProductId?: string | null;
  requestedBy: string;
}

export interface InterpretImportResult {
  status: ImportInterpretationStatus;
}

export const interpretImportTask = task({
  id: 'interpret-import',
  run: async (payload: InterpretImportPayload): Promise<InterpretImportResult> => {
    const service = createServiceClient();
    const workspaceId = payload.workspaceId as WorkspaceId;
    const userId = payload.requestedBy as UserId;

    try {
      const categories = await loadWorkspaceCategories(service, workspaceId);
      const status = await runImportInterpretationFromStorage({
        reads: service,
        writes: service,
        workspaceId,
        sessionId: payload.sessionId,
        targetProductId: (payload.targetProductId ?? null) as ProductId | null,
        categories,
        userId,
      });
      return { status };
    } catch (err) {
      // The runner fails the session itself on every expected path; this is the
      // last-resort net so an unexpected throw never strands 'interpreting'.
      const detail = err instanceof Error ? err.message : String(err);
      await updateImportSession(service, payload.sessionId, {
        status: 'failed',
        error: `Interpretation failed: ${detail.slice(0, 400)} — retry; your upload is kept.`,
        userId,
      }).catch(() => {});
      return { status: 'failed' };
    }
  },
});
