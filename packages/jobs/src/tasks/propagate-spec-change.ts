import { task } from '@trigger.dev/sdk';
import {
  createServiceClient,
  propagateFieldChange,
  propagateImportBatch,
  type BatchPropagationSummary,
  type PropagationSummary,
} from '@arther/db';
import type { SpecFieldId, UserId, WorkspaceId } from '@arther/types';

/**
 * G1.2/G6.2 — two-speed spec-change propagation as a durable Trigger.dev task.
 * One task, two modes, matching the two `@arther/db` entry points:
 *
 *   • `fieldId` set → single-field propagation (`propagateFieldChange`, G6.2),
 *     enqueued best-effort behind the field-save action;
 *   • `importSession` set → the coalesced import batch (`propagateImportBatch`,
 *     G6.2b), enqueued behind the import commit. `sessionId` rides along for
 *     traceability in the Trigger.dev run log.
 *
 * The app keeps its inline best-effort path when `TRIGGER_SECRET_KEY` is absent
 * (CI/local). Service-role throughout (the async plane has no auth.uid()); the
 * workspace scope guardrail is enforced inside the @arther/db entry points.
 */
export interface PropagateSpecChangePayload {
  workspaceId: string;
  changedBy: string;
  /** Single-field mode (G6.2). Mutually exclusive with `importSession`. */
  fieldId?: string;
  /** Import-batch mode (G6.2b). Mutually exclusive with `fieldId`. */
  importSession?: { sessionId: string; fieldIds: string[] };
}

export type PropagateSpecChangeResult = PropagationSummary | BatchPropagationSummary;

export const propagateSpecChangeTask = task({
  id: 'propagate-spec-change',
  run: async (payload: PropagateSpecChangePayload): Promise<PropagateSpecChangeResult> => {
    const service = createServiceClient();
    const scope = { workspaceId: payload.workspaceId as WorkspaceId };
    const changedBy = payload.changedBy as UserId;

    if (payload.fieldId) {
      return propagateFieldChange(service, scope, {
        fieldId: payload.fieldId as SpecFieldId,
        changedBy,
      });
    }
    if (payload.importSession) {
      return propagateImportBatch(service, scope, {
        fieldIds: payload.importSession.fieldIds as SpecFieldId[],
        changedBy,
      });
    }
    throw new Error('propagate-spec-change: payload needs fieldId or importSession');
  },
});
