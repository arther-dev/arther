'use server';

import { revalidatePath } from 'next/cache';
import { clearDomainOwner, setDomainOwner } from '@arther/db';
import { isUuid, type ComponentId, type ProductId, type UserId } from '@arther/types';
import { authorizeAction } from '../../../../lib/authorize';

/**
 * G6.3 — Settings → Domain ownership actions. Owner/admin only (canDo
 * 'workspace.manage', matching the 0006 `doc_write` RLS — defence in depth, so
 * the user-JWT client writes directly). A cleared scope falls back down the
 * routing ladder (spec §3.4 + 0033): product override → component default →
 * workspace default → document owner → workspace admin.
 */

export interface OwnershipFormState {
  error?: string;
  done?: boolean;
}

async function authorizeManage() {
  return authorizeAction('workspace.manage', 'Only workspace admins can manage domain ownership.');
}

function parseScope(formData: FormData): {
  category: string;
  productId: ProductId | null;
  componentId: ComponentId | null;
} | null {
  const category = String(formData.get('category') ?? '').trim();
  if (!category || category.length > 100) return null;
  const product = String(formData.get('product') ?? '');
  if (product && !isUuid(product)) return null;
  const component = String(formData.get('component') ?? '');
  if (component && !isUuid(component)) return null;
  if (product && component) return null; // scopes are mutually exclusive (0033)
  return {
    category,
    productId: product ? (product as ProductId) : null,
    componentId: component ? (component as ComponentId) : null,
  };
}

export async function setDomainOwnerAction(
  _prev: OwnershipFormState,
  formData: FormData,
): Promise<OwnershipFormState> {
  const scope = parseScope(formData);
  const owner = String(formData.get('owner') ?? '');
  if (!scope || !isUuid(owner)) return { error: 'Pick a category and an owner.' };

  const auth = await authorizeManage();
  if ('error' in auth) return { error: auth.error };

  try {
    await setDomainOwner(auth.supabase, {
      workspaceId: auth.workspace.id,
      fieldCategory: scope.category,
      productId: scope.productId,
      componentId: scope.componentId,
      ownerUserId: owner as UserId,
      setBy: auth.userId,
    });
  } catch {
    return { error: 'Could not save the domain owner.' };
  }
  revalidatePath('/settings/ownership');
  return { done: true };
}

export async function clearDomainOwnerAction(
  _prev: OwnershipFormState,
  formData: FormData,
): Promise<OwnershipFormState> {
  const scope = parseScope(formData);
  if (!scope) return { error: 'Malformed ownership scope.' };

  const auth = await authorizeManage();
  if ('error' in auth) return { error: auth.error };

  try {
    await clearDomainOwner(auth.supabase, {
      workspaceId: auth.workspace.id,
      fieldCategory: scope.category,
      productId: scope.productId,
      componentId: scope.componentId,
    });
  } catch {
    return { error: 'Could not clear the domain owner.' };
  }
  revalidatePath('/settings/ownership');
  return { done: true };
}
