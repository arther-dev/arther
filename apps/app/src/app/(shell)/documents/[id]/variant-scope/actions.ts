'use server';

import { revalidatePath } from 'next/cache';
import { setBlockVariantScope } from '@arther/db';
import { BLOCK_VARIANT_SCOPE_MODES, isUuid, type BlockVariantScopeMode, type ComponentId } from '@arther/types';
import { authorizeAction } from '../../../../../lib/authorize';

export interface ScopeActionResult {
  ok: boolean;
  error?: string;
}


/**
 * V.4 — set a block's variant scope (§3.4). Editor-gated (`doc.write`); the block
 * row is workspace-scoped by RLS. ALL clears the lists; DERIVED needs a gating
 * component; MANUAL needs at least one variant.
 */
export async function setBlockVariantScopeAction(
  documentId: string,
  blockId: string,
  mode: string,
  variantIds: string[],
  derivedComponentId: string | null,
): Promise<ScopeActionResult> {
  if (!isUuid(documentId) || !isUuid(blockId)) {
    return { ok: false, error: 'Invalid reference.' };
  }
  if (!(BLOCK_VARIANT_SCOPE_MODES as readonly string[]).includes(mode)) {
    return { ok: false, error: 'Invalid scope mode.' };
  }
  const m = mode as BlockVariantScopeMode;
  const ids = variantIds.filter((v) => isUuid(v));
  if (m === 'MANUAL' && ids.length === 0) {
    return { ok: false, error: 'Pick at least one variant for a manual scope.' };
  }
  if (m === 'DERIVED' && !(derivedComponentId && isUuid(derivedComponentId))) {
    return { ok: false, error: 'Pick the component this block depends on.' };
  }

  const auth = await authorizeAction('doc.write', 'Only editors can scope blocks.');
  if ('error' in auth) return { ok: false, error: auth.error };

  try {
    await setBlockVariantScope(auth.supabase, {
      workspaceId: auth.workspace.id,
      blockId,
      mode: m,
      variantIds: ids,
      derivedComponentId: m === 'DERIVED' ? (derivedComponentId as ComponentId) : null,
      userId: auth.userId,
    });
  } catch {
    return { ok: false, error: 'Could not save the block scope.' };
  }
  revalidatePath(`/documents/${documentId}/variant-scope`);
  revalidatePath(`/documents/${documentId}`);
  return { ok: true };
}
