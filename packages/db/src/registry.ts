import type { SupabaseClient } from '@supabase/supabase-js';
import { DbRuleError } from './errors';
import type { UnitId, UserId, WorkspaceId } from '@arther/types';

/**
 * F5.1 — the spec registry repository: per-workspace field categories
 * (`spec_categories`, seeded by 0003's seed_workspace_defaults) and custom
 * units (`units` with custom=true + workspace_id). Thin, typed calls over the
 * user-JWT client — RLS active (ADR-010).
 *
 * RLS reality (0003): reads are member-wide, but BOTH write policies are
 * owner/admin only (`categories_write`, `units_write` — Settings surfaces).
 * Callers must gate creates behind canDo 'workspace.manage'; an editor-context
 * insert is refused at the row.
 */

export interface SpecCategoryRow {
  id: string;
  workspace_id: WorkspaceId;
  name: string;
  built_in: boolean;
  display_order: number;
}

/**
 * The workspace's category authority (visible list, hidden excluded), in
 * display order. This — not the UI's seed constant — is what field forms and
 * the import vocabulary validate against.
 */
export async function listCategories(
  client: SupabaseClient,
  workspaceId: WorkspaceId,
): Promise<SpecCategoryRow[]> {
  const { data, error } = await client
    .from('spec_categories')
    .select('id, workspace_id, name, built_in, display_order')
    .eq('workspace_id', workspaceId)
    .eq('hidden', false)
    .order('display_order')
    .order('name');
  if (error) throw new Error(`listCategories: ${error.message}`);
  return (data ?? []) as SpecCategoryRow[];
}

/**
 * Add a custom category at the end of the list. Admin-only at the row (0003
 * `categories_write`). The unique (workspace_id, name) constraint surfaces as
 * a user-safe DbRuleError so actions can show it verbatim.
 */
export async function createCategory(
  client: SupabaseClient,
  input: { workspaceId: WorkspaceId; name: string; createdBy: UserId },
): Promise<string> {
  // Next slot after the current tail (hidden rows included so a later unhide
  // can't collide); the seeded built-ins occupy 1..7.
  const { data: tail, error: maxError } = await client
    .from('spec_categories')
    .select('display_order')
    .eq('workspace_id', input.workspaceId)
    .order('display_order', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxError) throw new Error(`createCategory: ${maxError.message}`);
  const nextOrder = ((tail?.display_order as number | undefined) ?? 0) + 1;

  const { data, error } = await client
    .from('spec_categories')
    .insert({
      workspace_id: input.workspaceId,
      name: input.name,
      built_in: false,
      display_order: nextOrder,
      created_by: input.createdBy,
      updated_by: input.createdBy,
    })
    .select('id')
    .single();
  if (error) {
    if (error.code === '23505') {
      throw new DbRuleError(`A category named “${input.name}” already exists.`);
    }
    throw new Error(`createCategory: ${error.message}`);
  }
  return data.id as string;
}

/** A workspace's own units — the Settings → Spec registry listing. */
export interface CustomUnitRow {
  id: UnitId;
  name: string;
  symbol: string;
  dimension: string;
  si_factor: number;
}

export async function listCustomUnits(
  client: SupabaseClient,
  workspaceId: WorkspaceId,
): Promise<CustomUnitRow[]> {
  const { data, error } = await client
    .from('units')
    .select('id, name, symbol, dimension, si_factor')
    .eq('workspace_id', workspaceId)
    .eq('custom', true)
    .order('dimension')
    .order('name');
  if (error) throw new Error(`listCustomUnits: ${error.message}`);
  return (data ?? []) as CustomUnitRow[];
}

/**
 * Create a workspace-scoped custom unit (§3.6 unit registry). Admin-only at
 * the row (0003 `units_write`). Appears in every unit picker automatically —
 * `listUnits` already reads global built-ins OR the workspace's rows.
 */
export async function createUnit(
  client: SupabaseClient,
  input: {
    workspaceId: WorkspaceId;
    name: string;
    symbol: string;
    dimension: string;
    siFactor: number;
    createdBy: UserId;
  },
): Promise<UnitId> {
  const { data, error } = await client
    .from('units')
    .insert({
      workspace_id: input.workspaceId,
      name: input.name,
      symbol: input.symbol,
      dimension: input.dimension,
      si_factor: input.siFactor,
      custom: true,
      created_by: input.createdBy,
      updated_by: input.createdBy,
    })
    .select('id')
    .single();
  if (error) throw new Error(`createUnit: ${error.message}`);
  return data.id as UnitId;
}
