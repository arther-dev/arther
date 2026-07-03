import type { SupabaseClient } from '@supabase/supabase-js';
import type { DocumentId, GenerationCommitBlock, GenerationRunId } from '@arther/types';
import { rpcError } from './errors';
import { scopedServiceQuery, type WorkspaceScope } from './guard';

/**
 * G2.6 — commit a generation run into a Draft via the 0018 `commit_generation`
 * RPC: atomic document + revision + block tree + spec references, with
 * zero-hallucination resolution (each `specRefs.fieldId` is resolved to the
 * field's CURRENT version in the DB and rejected if unknown/valueless, G2.5).
 *
 * Service-role only (the RPC's EXECUTE is revoked from clients), so this takes
 * the SERVICE client under a workspace scope (guardrail 1). The app authorizes
 * `doc.generate` before reaching here. The block shape (`GenerationCommitBlock`)
 * is the `@arther/types` contract the generation assembler produces.
 */
export type { GenerationCommitBlock };

export interface GenerationCommitResult {
  documentId: DocumentId;
  /** Committed block ids in insertion (= submitted array) order — for per-block
   *  follow-ups (variant scopes, merge-conflict versions) without a tree reload. */
  blockIds: string[];
}

export async function commitGeneration(
  service: SupabaseClient,
  scope: WorkspaceScope,
  input: { runId: GenerationRunId; title: string; blocks: GenerationCommitBlock[] },
): Promise<GenerationCommitResult> {
  return scopedServiceQuery(scope, async () => {
    const blocks = input.blocks.map((block) => ({
      type: block.type,
      source: block.source,
      content: block.content,
      degradation: block.degradation ?? {},
      text_content: block.textContent ?? null,
      spec_refs: (block.specRefs ?? []).map((ref) => ({ field_id: ref.fieldId })),
      brief_ref: block.briefRef
        ? {
            brief_id: block.briefRef.briefId,
            fragment_key: block.briefRef.fragmentKey,
            content_snapshot: block.briefRef.contentSnapshot ?? null,
          }
        : null,
      placeholder_ref: block.placeholderRef
        ? {
            entity_type: block.placeholderRef.entityType,
            entity_id: block.placeholderRef.entityId,
            fragment_key: block.placeholderRef.fragmentKey,
            section_name: block.placeholderRef.sectionName ?? null,
          }
        : null,
    }));
    const { data, error } = await service.rpc('commit_generation', {
      p_run_id: input.runId,
      p_title: input.title,
      p_blocks: blocks,
    });
    if (error) throw rpcError('commitGeneration', error);
    const row = data as { document_id: string; block_ids: string[] };
    return { documentId: row.document_id as DocumentId, blockIds: row.block_ids ?? [] };
  });
}
