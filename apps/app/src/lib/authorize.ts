import type { SupabaseClient } from '@supabase/supabase-js';
import { roleAllows, type Action } from '@arther/authz';
import { getActiveWorkspace, getDocument, type ActiveWorkspace } from '@arther/db';
import { canManageDocumentLifecycle, isUuid, type DocumentId, type UserId } from '@arther/types';
import { getSupabaseServer } from './supabase/server';

export interface AuthorizedContext {
  supabase: SupabaseClient;
  userId: UserId;
  workspace: ActiveWorkspace;
}

export interface AuthorizedDocumentContext extends AuthorizedContext {
  document: NonNullable<Awaited<ReturnType<typeof getDocument>>>;
}

/**
 * The one authorization preamble every server action shares (guardrail 1, F3):
 * provisioned client → signed-in user → active workspace → permission check.
 * getActiveWorkspace already returns the caller's membership role, so the
 * check is roleAllows() — the canDo decision table — with no second
 * workspace_members round trip. RLS stays active behind it (defence in depth).
 */
export async function authorizeAction(
  action: Action,
  denied: string,
): Promise<AuthorizedContext | { error: string }> {
  const supabase = await getSupabaseServer();
  if (!supabase) return { error: 'Not configured in this environment yet.' };
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: 'Not signed in.' };
  const workspace = await getActiveWorkspace(supabase);
  if (!workspace) return { error: 'No workspace yet — create one first.' };
  if (!roleAllows(workspace.role, action)) return { error: denied };
  return { supabase, userId: user.id as UserId, workspace };
}

/**
 * The document-scoped preamble the documents/[id] action files share: the
 * standard bootstrap above plus the document lookup and — for lifecycle
 * operations — the owner-or-admin gate (spec §4.3, `canManageDocumentLifecycle`).
 * RLS and the guarded conditional UPDATEs sit behind this as defence in depth.
 */
export async function authorizeDocumentAction(
  documentId: string,
  action: Action,
  denied: string,
  opts: { requireLifecycleOwnership?: boolean } = {},
): Promise<AuthorizedDocumentContext | { error: string }> {
  if (!isUuid(documentId)) return { error: 'Invalid document.' };
  const auth = await authorizeAction(action, denied);
  if ('error' in auth) return auth;
  const document = await getDocument(auth.supabase, documentId as DocumentId);
  if (!document) return { error: 'Document not found.' };
  if (opts.requireLifecycleOwnership) {
    if (!document.current_revision_id) return { error: 'Document not found.' };
    if (
      !canManageDocumentLifecycle({
        documentOwnerId: document.owner_id,
        userId: auth.userId,
        role: auth.workspace.role,
      })
    ) {
      return { error: 'Only the document owner or a workspace admin can change its status.' };
    }
  }
  return { ...auth, document };
}
