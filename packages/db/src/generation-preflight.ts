import type { SupabaseClient } from '@supabase/supabase-js';
import type { PreflightField, ProductId } from '@arther/types';
import { loadGenerationFields } from './generation-context';

/**
 * G2.1 — assemble the pre-flight field list for a product: its own spec fields
 * plus the fields of every attached component, each reduced to what the
 * readiness report needs (category, populated, required, owner). A pure
 * projection over `loadGenerationFields` — the same traversal the generator
 * uses at G2.2, so the report can never disagree with the run. Over the
 * user-JWT client, so RLS scopes it to the caller's workspace. `populated` is
 * `value is not null` — the spec convention for "entered" (0003).
 */
export async function listPreflightFields(
  client: SupabaseClient,
  productId: ProductId,
): Promise<PreflightField[]> {
  const fields = await loadGenerationFields(client, productId);
  return fields.map((f): PreflightField => ({
    name: f.name,
    category: f.category,
    required: f.required,
    populated: f.value !== null,
    owner: f.owner,
    componentName: f.owner === 'component' ? (f.component_name ?? undefined) : undefined,
  }));
}
