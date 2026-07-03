import type { SupabaseClient } from '@supabase/supabase-js';
import { createAiGateway } from '@arther/ai-gateway';
import {
  getImportSession,
  listUnits,
  loadCurrentSpecState,
  updateImportSession,
  type ImportInterpretation,
} from '@arther/db';
import {
  buildInterpretationPrompt,
  interpretedImportSchema,
  normalizeImport,
  parseWorkbook,
  reconcile,
  type ParsedWorkbook,
} from '@arther/spec-import';
import type { ProductId, UserId, WorkspaceId } from '@arther/types';

/**
 * F7.2/F7.3 (ADR-006) — the spreadsheet-import interpretation runner, shared by
 * the `interpret-import` Trigger.dev task (durable path) and the app's inline
 * fallback (keyless CI/local). This module MUST NOT import '@trigger.dev/sdk' —
 * the app bundles it via the `@arther/jobs/import-runner` subpath, and the SDK
 * belongs to the task runtime only (IMPLEMENTATION_PLAN.md §7.7).
 *
 * Clients are parameterized, same as the generation runner: `reads` is the
 * context-loading client — the app passes the user-JWT client so RLS stays
 * active on the inline path; the task passes the service client (the async
 * plane has no auth.uid()). `writes` does the session status writes.
 */
export interface ImportRunnerContext {
  /** Context loads (units, target product name, current spec state). */
  reads: SupabaseClient;
  /** `import_sessions` status/proposal writes. */
  writes: SupabaseClient;
  workspaceId: WorkspaceId;
  sessionId: string;
  targetProductId: ProductId | null;
  /** Workspace field categories for the prompt + normalisation. The app passes
   *  its CATEGORIES constant; the task loads them via `loadWorkspaceCategories`. */
  categories: string[];
  /** `updated_by` attribution on every session write. */
  userId: UserId;
}

export type ImportInterpretationStatus = 'proposed' | 'failed';

/** The 0003 per-workspace seeds — fallback if `spec_categories` reads empty. */
const BUILT_IN_CATEGORIES = [
  'Electrical',
  'Mechanical',
  'Performance',
  'Thermal',
  'Environmental',
  'Compliance',
  'General',
];

/**
 * The task's category source: the workspace's `spec_categories` rows (seeded by
 * 0003, admin-editable in Settings), falling back to the built-in seed list so
 * an interpretation never runs with an empty category vocabulary.
 */
export async function loadWorkspaceCategories(
  client: SupabaseClient,
  workspaceId: WorkspaceId,
): Promise<string[]> {
  const { data, error } = await client
    .from('spec_categories')
    .select('name')
    .eq('workspace_id', workspaceId)
    .order('display_order', { ascending: true });
  if (error) throw new Error(`loadWorkspaceCategories: ${error.message}`);
  const names = (data ?? []).map((row) => row.name as string);
  return names.length > 0 ? names : BUILT_IN_CATEGORIES;
}

const STORAGE_BUCKET = 'spec-imports';

/**
 * F7.2/F7.3: Claude structural interpretation → registry normalisation →
 * SpecReconciler plan, persisted on the session (F7.7). Failures land in
 * status='failed' with an honest message — never a half-written proposal.
 */
export async function runImportInterpretation(
  ctx: ImportRunnerContext,
  input: { workbook: ParsedWorkbook },
): Promise<ImportInterpretationStatus> {
  const { reads, writes, workspaceId, sessionId, targetProductId, categories, userId } = ctx;
  const { workbook } = input;

  await updateImportSession(writes, sessionId, {
    status: 'interpreting',
    userId,
  });

  const gateway = createAiGateway({
    apiKey: process.env.ANTHROPIC_API_KEY,
    onUsage: (usage) => console.info('[ai-gateway] import interpretation', JSON.stringify(usage)),
  });
  if (!gateway.provisioned) {
    await updateImportSession(writes, sessionId, {
      status: 'failed',
      error:
        'AI interpretation isn’t provisioned yet (ANTHROPIC_API_KEY, IMPLEMENTATION_PLAN.md §6). The uploaded file is kept — retry once the key is set.',
      userId,
    });
    return 'failed';
  }

  const units = await listUnits(reads, workspaceId);
  let targetProductName: string | null = null;
  if (targetProductId) {
    const { data } = await reads
      .from('products')
      .select('name')
      .eq('id', targetProductId)
      .maybeSingle();
    targetProductName = (data?.name as string) ?? null;
  }

  try {
    const { system, user } = buildInterpretationPrompt({
      workbook,
      units,
      categories,
      targetProductName,
    });
    const interpreted = await gateway.structured({
      schema: interpretedImportSchema,
      system,
      user,
    });
    const normalized = normalizeImport(interpreted, workbook, units, categories);
    const interpretation: ImportInterpretation = {
      interpreted,
      normalized,
      warnings: normalized.warnings,
    };
    const current = await loadCurrentSpecState(reads, {
      workspaceId,
      targetProductId,
      componentNames: normalized.components.map((c) => c.name),
    });
    const plan = reconcile(normalized, current);
    await updateImportSession(writes, sessionId, {
      status: 'proposed',
      interpretation,
      proposedMutations: plan.mutations,
      userId,
    });
    return 'proposed';
  } catch (e) {
    // Surface the real cause: log the full error for the runtime logs, and
    // persist a concise reason so the owner sees what actually failed instead
    // of a generic "Interpretation failed".
    console.error('[import] interpretation failed for session', sessionId, e);
    const detail = e instanceof Error ? e.message : String(e);
    await updateImportSession(writes, sessionId, {
      status: 'failed',
      error: `Interpretation failed: ${detail.slice(0, 400)} — retry; your upload is kept.`,
      userId,
    });
    return 'failed';
  }
}

/**
 * The task's entry: re-parse the workbook from the stored upload
 * (`import_sessions.file_storage_key`, `spec-imports` bucket) then run the same
 * core. A missing/unreadable storage object fails the session honestly — the
 * documented degrade (the app only enqueues when the upload landed in storage).
 */
export async function runImportInterpretationFromStorage(
  ctx: ImportRunnerContext,
): Promise<ImportInterpretationStatus> {
  const { reads, writes, sessionId, userId } = ctx;

  const session = await getImportSession(reads, sessionId);
  if (!session) {
    console.error('[import] session not found for durable interpretation', sessionId);
    return 'failed';
  }
  if (!session.file_storage_key) {
    await updateImportSession(writes, sessionId, {
      status: 'failed',
      error: 'The original upload isn’t in storage — start a new import with the file.',
      userId,
    });
    return 'failed';
  }
  const download = await reads.storage.from(STORAGE_BUCKET).download(session.file_storage_key);
  if (download.error || !download.data) {
    await updateImportSession(writes, sessionId, {
      status: 'failed',
      error: 'Could not fetch the stored upload — start a new import with the file.',
      userId,
    });
    return 'failed';
  }
  let workbook: ParsedWorkbook;
  try {
    workbook = await parseWorkbook({
      filename: session.source_filename ?? 'upload.xlsx',
      bytes: new Uint8Array(await download.data.arrayBuffer()),
    });
  } catch {
    await updateImportSession(writes, sessionId, {
      status: 'failed',
      error: 'The stored upload could not be parsed — start a new import.',
      userId,
    });
    return 'failed';
  }
  return runImportInterpretation(ctx, { workbook });
}
