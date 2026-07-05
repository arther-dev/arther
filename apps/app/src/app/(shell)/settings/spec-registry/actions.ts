'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { createCategory, createUnit, DbRuleError } from '@arther/db';
import { requiredText, TEXT_LIMITS } from '@arther/types';
import { authorizeAction } from '../../../../lib/authorize';

export interface SpecRegistryFormState {
  error?: string;
  done?: boolean;
}

/**
 * F5.1 Spec registry — categories and custom units are Settings surfaces:
 * the 0003 RLS (`categories_write`, `units_write`) is owner/admin only, so
 * these actions gate on canDo 'workspace.manage' (RLS behind it, defence in
 * depth) and the user-JWT client does the writes.
 */
async function authorizeManage() {
  return authorizeAction(
    'workspace.manage',
    'Only workspace owners and admins can manage the spec registry.',
  );
}

const categorySchema = z.object({
  name: requiredText('Name the category.', TEXT_LIMITS.category),
});

export async function createCategoryAction(
  _prev: SpecRegistryFormState,
  formData: FormData,
): Promise<SpecRegistryFormState> {
  const parsed = categorySchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0]!.message };

  const auth = await authorizeManage();
  if ('error' in auth) return { error: auth.error };

  try {
    await createCategory(auth.supabase, {
      workspaceId: auth.workspace.id,
      name: parsed.data.name,
      createdBy: auth.userId,
    });
  } catch (e) {
    // F8.5 — the duplicate-name rule is user-safe; anything else stays generic.
    return { error: e instanceof DbRuleError ? e.message : 'Could not create the category.' };
  }
  revalidatePath('/settings/spec-registry');
  revalidatePath('/specs');
  revalidatePath('/specs/library');
  return { done: true };
}

const unitSchema = z.object({
  name: requiredText('Name the unit.'),
  symbol: requiredText('Give the unit a symbol.', TEXT_LIMITS.tag),
  dimension: requiredText('Pick or name a dimension.', TEXT_LIMITS.tag),
  siFactor: z.coerce
    .number({ message: 'Enter the factor to the SI base as a number.' })
    .finite()
    .positive({ message: 'The SI factor must be positive.' }),
});

export async function createUnitAction(
  _prev: SpecRegistryFormState,
  formData: FormData,
): Promise<SpecRegistryFormState> {
  const parsed = unitSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0]!.message };

  const auth = await authorizeManage();
  if ('error' in auth) return { error: auth.error };

  try {
    await createUnit(auth.supabase, {
      workspaceId: auth.workspace.id,
      name: parsed.data.name,
      symbol: parsed.data.symbol,
      dimension: parsed.data.dimension,
      siFactor: parsed.data.siFactor,
      createdBy: auth.userId,
    });
  } catch {
    return { error: 'Could not create the unit.' };
  }
  revalidatePath('/settings/spec-registry');
  revalidatePath('/specs');
  revalidatePath('/specs/library');
  return { done: true };
}
