import Link from 'next/link';
import {
  getActiveWorkspace,
  listRecentBlockEdits,
  listStaleBriefReferencesForDocument,
  listStaleReferencesForDocument,
  listUsersByIds,
  loadDocumentTree,
  resolveSpecFields,
} from '@arther/db';
import { isUuid, summarizeBriefStaleness, summarizeStaleness, type DocumentId } from '@arther/types';
import { AppShell, EmptyState } from '@arther/ui';
import { getSupabaseServer } from '../../../../../lib/supabase/server';
import { DocumentEditor } from './DocumentEditor';

/**
 * G4.1 — the block editor surface. Loads the working revision's block tree (G3)
 * and hands it to the three-panel editor shell. Read-only canvas for now; the
 * editing model (G4.3) and property editors (G4.2) build on this.
 */
export default async function EditDocumentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await getSupabaseServer();
  if (!supabase) {
    return (
      <AppShell>
        <EmptyState
          title="Document editor"
          description="The block editor opens here once the workspace is provisioned (PROVISIONING.md)."
        />
      </AppShell>
    );
  }

  const workspace = await getActiveWorkspace(supabase);
  if (!workspace) {
    return (
      <AppShell>
        <EmptyState
          title="Create your workspace first"
          description="Documents live inside a workspace."
          primaryAction={
            <Link className="ui-btn ui-btn--primary" href="/welcome">
              Create workspace
            </Link>
          }
        />
      </AppShell>
    );
  }

  const notFound = (
    <AppShell>
      <EmptyState
        title="Document not found"
        description="It may have been deleted, or you don’t have access to it."
        secondaryAction={
          <Link className="ui-btn ui-btn--ghost" href="/specs">
            Back to Specs
          </Link>
        }
      />
    </AppShell>
  );
  if (!isUuid(id)) return notFound;

  // All four reads key off the document id alone, so they run together (the
  // presence read pulls a ~5-minute window of recent block edits, G5.1).
  const PRESENCE_WINDOW_MS = 5 * 60 * 1000;
  const presenceSince = new Date(Date.now() - PRESENCE_WINDOW_MS).toISOString();
  const [tree, staleRefs, briefStaleRefs, recentEdits, userRes] = await Promise.all([
    loadDocumentTree(supabase, id as DocumentId),
    listStaleReferencesForDocument(supabase, id as DocumentId),
    listStaleBriefReferencesForDocument(supabase, id as DocumentId),
    listRecentBlockEdits(supabase, id as DocumentId, presenceSince),
    supabase.auth.getUser(),
  ]);
  if (!tree) return notFound;

  const stale = summarizeStaleness(staleRefs);
  const briefStale = summarizeBriefStaleness(briefStaleRefs);

  // G5.1 — the honest presence advisory: the most recent block edit on this
  // working revision by *another* member inside the window. Name resolved with
  // one users read, only when there is someone to name. No Realtime, no polling.
  const meId = userRes.data.user?.id ?? null;
  const otherEdit = recentEdits.find(
    (e) => e.revisionId === tree.revision.id && e.userId !== meId,
  );
  let presence: { name: string; minutesAgo: number } | null = null;
  if (otherEdit) {
    const who = (await listUsersByIds(supabase, [otherEdit.userId])).get(otherEdit.userId);
    presence = {
      name: who?.name ?? who?.email ?? 'Another member',
      minutesAgo: Math.floor((Date.now() - new Date(otherEdit.lastEditedAt).getTime()) / 60000),
    };
  }

  // G4 live data blocks — resolve current field values for spec_table + chart.
  const resolved = tree.blocks.some(
    (b) => b.content.type === 'spec_table' || b.content.type === 'chart',
  )
    ? await resolveSpecFields(supabase, tree.document.product_id, workspace.id)
    : undefined;

  return (
    <DocumentEditor
      documentId={tree.document.id}
      revisionId={tree.revision.id}
      title={tree.document.title}
      state={tree.revision.state}
      staleFields={stale.fields}
      staleBlockIds={stale.blockIds}
      staleBriefKeys={briefStale.keys}
      staleBriefBlockIds={briefStale.blockIds}
      resolved={resolved}
      presence={presence}
      blocks={tree.blocks.map((b) => ({
        id: b.id,
        content: b.content,
        type: b.type,
        source: b.source,
        lastEditedAt: b.last_edited_at,
      }))}
    />
  );
}
