'use server';

import { revalidatePath } from 'next/cache';
import {
  createServiceClient,
  DbRuleError,
  dispatchNotification,
  overrideApproval,
  recordApproval,
  recordDocumentStateChange,
  type DocumentRow,
} from '@arther/db';
import { isUuid, overrideApprovalSchema, recordApprovalSchema, type ApprovalRoleId, type DocumentId, type DocumentRevisionId, type UserId, type WorkspaceId } from '@arther/types';
import { authorizeDocumentAction } from '../../../../lib/authorize';

/**
 * C3.5 / C9.6 — after an approval outcome (spec §9.2: a reached Approved state, or
 * a Send-back to Draft) meter a `document_state_changed` analytics event and notify
 * the document owner. Both are best-effort and service-role (notifications and
 * analytics_events have no authenticated INSERT). Metering fires for every outcome —
 * including an owner's own override — while the notification is skipped when the
 * owner is the actor (you don't notify yourself).
 */
async function notifyApprovalOutcome(
  workspaceId: WorkspaceId,
  document: DocumentRow,
  state: string,
  action: string,
  actorId: UserId,
): Promise<void> {
  const eventType =
    state === 'approved'
      ? ('document_approved' as const)
      : action === 'rejected'
        ? ('document_rejected' as const)
        : null;
  if (!eventType) return;
  try {
    await Promise.all([
      recordDocumentStateChange({
        workspaceId,
        documentId: document.id as DocumentId,
        actorUserId: actorId,
        action,
        to: state,
        via: 'approval',
      }),
      document.owner_id && document.owner_id !== actorId
        ? dispatchNotification(createServiceClient(), {
            workspaceId,
            recipientIds: [document.owner_id],
            eventType,
            payload: { documentId: document.id, documentTitle: document.title },
          })
        : Promise.resolve(),
    ]);
  } catch {
    // ignore — metering and notifications are best-effort
  }
}

export interface ApprovalResult {
  ok: boolean;
  error?: string;
  /** The document's resulting lifecycle state. */
  state?: string;
}

/**
 * C1.1/C1.2 — record an approver's Approve or Send-back on a document in Review.
 * `doc.approve` is a viewer-level seat right (billing spec); the deeper checks —
 * the caller is an assigned approver for the role, the document is in Review,
 * a reason accompanies a rejection — are enforced by the `record_approval` RPC
 * (migration 0019), which also advances the state machine atomically.
 */
export async function recordApprovalAction(
  documentId: string,
  revisionId: string,
  input: unknown,
): Promise<ApprovalResult> {
  if (!isUuid(revisionId)) return { ok: false, error: 'Invalid document.' };
  const parsed = recordApprovalSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]!.message };

  const auth = await authorizeDocumentAction(
    documentId,
    'doc.approve',
    'You can’t review documents in this workspace.',
  );
  if ('error' in auth) return { ok: false, error: auth.error };

  try {
    const state = await recordApproval(auth.supabase, {
      revisionId: revisionId as DocumentRevisionId,
      roleId: parsed.data.roleId as ApprovalRoleId,
      action: parsed.data.action,
      reason: parsed.data.reason ?? null,
    });
    await notifyApprovalOutcome(auth.workspace.id, auth.document, state, parsed.data.action, auth.userId);
    revalidatePath(`/documents/${documentId}`);
    revalidatePath(`/documents/${documentId}/edit`);
    return { ok: true, state };
  } catch (err) {
    // RPC rule violations (not an assigned approver, not in review, …) are
    // author-written and safe to show; anything else is generic.
    if (err instanceof DbRuleError) return { ok: false, error: err.message };
    return { ok: false, error: 'Could not record your review.' };
  }
}

/**
 * C1.5 — the document owner (or a workspace admin) overrides a role's approval
 * with a mandatory reason. Seat-gated here (`doc.submit`); the `override_approval`
 * RPC enforces owner/admin and writes the flagged audit_log entry.
 */
export async function overrideApprovalAction(
  documentId: string,
  revisionId: string,
  input: unknown,
): Promise<ApprovalResult> {
  if (!isUuid(revisionId)) return { ok: false, error: 'Invalid document.' };
  const parsed = overrideApprovalSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]!.message };

  const auth = await authorizeDocumentAction(documentId, 'doc.submit', 'You can’t override approvals.');
  if ('error' in auth) return { ok: false, error: auth.error };

  try {
    const state = await overrideApproval(auth.supabase, {
      revisionId: revisionId as DocumentRevisionId,
      roleId: parsed.data.roleId as ApprovalRoleId,
      reason: parsed.data.reason,
    });
    // An override can only complete approval (never rejects); 'override' isn't a reject.
    await notifyApprovalOutcome(auth.workspace.id, auth.document, state, 'override', auth.userId);
    revalidatePath(`/documents/${documentId}`);
    revalidatePath(`/documents/${documentId}/edit`);
    return { ok: true, state };
  } catch (err) {
    if (err instanceof DbRuleError) return { ok: false, error: err.message };
    return { ok: false, error: 'Could not override the approval.' };
  }
}
