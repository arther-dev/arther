'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { rateLimit } from '@arther/rate-limit';
import {
  commitImportSession,
  createImportSession,
  createServiceClient,
  DbRuleError,
  getImportSession,
  propagateImportBatch,
  setImportSessionTriggerRun,
  updateImportSession,
  type ImportSessionRow,
} from '@arther/db';
import {
  loadWorkspaceCategories,
  runImportInterpretation,
  type ImportRunnerContext,
} from '@arther/jobs/import-runner';
import {
  importDecisionsSchema,
  parseWorkbook,
  SpreadsheetParseError,
  type ImportDecisions,
  type ParsedWorkbook,
  type PlannedMutation,
} from '@arther/spec-import';
import { parseFieldValue, type ProductId, type SpecFieldId } from '@arther/types';
import { authorizeAction } from '../../../../lib/authorize';
import {
  triggerImportInterpretation,
  triggerSpecChangePropagation,
} from '../../../../lib/trigger-propagation';
import { parseDecisions, recomputePlan } from './plan';

export interface ImportFormState {
  error?: string;
}

const STORAGE_BUCKET = 'spec-imports';
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** Import is spec mutation — editor-gated end to end (canDo + RLS behind it). */
async function authorize() {
  return authorizeAction('spec.write', 'Viewers can’t import specs — ask for an Editor seat.');
}

type Authorized = Exclude<Awaited<ReturnType<typeof authorize>>, { error: string }>;

const uploadSchema = z.object({
  targetProductId: z.string().uuid().optional().or(z.literal('')),
});

export async function uploadAndInterpretAction(
  _prev: ImportFormState,
  formData: FormData,
): Promise<ImportFormState> {
  const head = uploadSchema.safeParse({ targetProductId: formData.get('targetProductId') });
  if (!head.success) return { error: 'Invalid import request.' };
  const file = formData.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return { error: 'Choose an .xlsx or .csv file first.' };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return { error: 'That file is over 15 MB — export a leaner sheet and retry.' };
  }

  const auth = await authorize();
  if ('error' in auth) return { error: auth.error };

  // F8.2 — cap interpretations per member; each one is a paid AI call.
  const throttle = await rateLimit('import', auth.userId);
  if (!throttle.success) {
    return { error: `Too many imports in a short window — wait ${throttle.retryAfterSeconds}s and retry.` };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  let workbook: ParsedWorkbook;
  try {
    workbook = await parseWorkbook({ filename: file.name, bytes });
  } catch (e) {
    return {
      error: e instanceof SpreadsheetParseError ? e.message : 'Could not read that file.',
    };
  }

  const targetProductId = head.data.targetProductId
    ? (head.data.targetProductId as ProductId)
    : undefined;
  const sessionId = await createImportSession(auth.supabase, {
    workspaceId: auth.workspace.id,
    targetProductId,
    filename: file.name,
    createdBy: auth.userId,
  });

  // F7.1: the raw upload is the audit trail. Best-effort — a missing bucket
  // must not block the import (the parsed bytes are already in hand).
  const storageKey = `${auth.workspace.id}/${sessionId}/${sanitizeFilename(file.name)}`;
  const uploaded = await auth.supabase.storage
    .from(STORAGE_BUCKET)
    .upload(storageKey, bytes, { contentType: file.type || 'application/octet-stream' });
  if (!uploaded.error) {
    await auth.supabase
      .from('import_sessions')
      .update({ file_storage_key: storageKey, updated_by: auth.userId })
      .eq('id', sessionId);
  }

  // ADR-006 — durable-first: with `TRIGGER_SECRET_KEY` the `interpret-import`
  // task does the AI call on Trigger.dev's compute (it re-parses the stored
  // upload), so we redirect immediately and the session page shows the
  // 'interpreting' state (F7.7). The durable path requires the storage upload
  // to have landed — without `file_storage_key` the task can't load its input,
  // so fall back inline (the parsed bytes are still in hand), same as when the
  // key is absent or the enqueue fails.
  const enqueued = uploaded.error
    ? false
    : await enqueueInterpretation(auth, sessionId, targetProductId ?? null);
  if (!enqueued) {
    await runImportInterpretation(
      await inlineRunnerContext(auth, sessionId, targetProductId ?? null),
      { workbook },
    );
  }
  redirect(`/specs/import/${sessionId}`);
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^\w.\- ]+/g, '_').slice(-120);
}

/**
 * F7.2/F7.3 — the interpretation itself lives in the shared runner
 * (`@arther/jobs/import-runner`), used durably by the `interpret-import` task
 * and inline here as the fallback. The inline path keeps the user-JWT client
 * for reads AND writes — exactly the pre-runner behavior (RLS stays active).
 * Categories come from the workspace's `spec_categories` rows via the same
 * `loadWorkspaceCategories` the durable task uses (F5.1) — custom categories
 * are part of the interpretation vocabulary on both paths.
 */
async function inlineRunnerContext(
  auth: Authorized,
  sessionId: string,
  targetProductId: ProductId | null,
): Promise<ImportRunnerContext> {
  return {
    reads: auth.supabase,
    writes: auth.supabase,
    workspaceId: auth.workspace.id,
    sessionId,
    targetProductId,
    categories: await loadWorkspaceCategories(auth.supabase, auth.workspace.id),
    userId: auth.userId,
  };
}

/**
 * Enqueue the durable `interpret-import` task and record its run handle in
 * `import_sessions.trigger_run_id` (ADR-006). Returns whether the task was
 * actually enqueued — `false` means run the shared runner inline. The handle
 * write is best-effort traceability; the state machine doesn't depend on it.
 */
async function enqueueInterpretation(
  auth: Authorized,
  sessionId: string,
  targetProductId: ProductId | null,
): Promise<boolean> {
  const runHandleId = await triggerImportInterpretation({
    sessionId,
    workspaceId: auth.workspace.id,
    targetProductId,
    requestedBy: auth.userId,
  });
  if (!runHandleId) return false;
  try {
    await setImportSessionTriggerRun(auth.supabase, sessionId, {
      triggerRunId: runHandleId,
      userId: auth.userId,
    });
  } catch (e) {
    console.error('[import] recording trigger_run_id failed', sessionId, e);
  }
  return true;
}

/** Re-run interpretation from the stored upload (error state → Retry). */
export async function retryInterpretationAction(
  _prev: ImportFormState,
  formData: FormData,
): Promise<ImportFormState> {
  const parsed = z.object({ sessionId: z.string().uuid() }).safeParse({
    sessionId: formData.get('sessionId'),
  });
  if (!parsed.success) return { error: 'Invalid session.' };

  const auth = await authorize();
  if ('error' in auth) return { error: auth.error };

  // F8.2 — re-interpretation is the same paid AI call; throttle it too.
  const throttle = await rateLimit('import', auth.userId);
  if (!throttle.success) {
    return { error: `Too many imports in a short window — wait ${throttle.retryAfterSeconds}s and retry.` };
  }

  const session = await getImportSession(auth.supabase, parsed.data.sessionId);
  if (!session) return { error: 'Import session not found.' };
  if (session.status !== 'failed') return { error: 'Only failed imports can be retried.' };
  if (!session.file_storage_key) {
    return { error: 'The original upload isn’t in storage — start a new import with the file.' };
  }
  const download = await auth.supabase.storage
    .from(STORAGE_BUCKET)
    .download(session.file_storage_key);
  if (download.error || !download.data) {
    return { error: 'Could not fetch the stored upload — start a new import with the file.' };
  }
  let workbook: ParsedWorkbook;
  try {
    workbook = await parseWorkbook({
      filename: session.source_filename ?? 'upload.xlsx',
      bytes: new Uint8Array(await download.data.arrayBuffer()),
    });
  } catch {
    return { error: 'The stored upload could not be parsed — start a new import.' };
  }
  // ADR-006 — durable-first, like the upload path. The download+parse above
  // stays inline as pre-validation (an unreadable stored upload errors here,
  // immediately) and doubles as the fallback input. Flip the session out of
  // 'failed' BEFORE enqueueing so this action never overwrites a state the
  // task has already advanced.
  await updateImportSession(auth.supabase, session.id, {
    status: 'interpreting',
    userId: auth.userId,
  });
  const enqueued = await enqueueInterpretation(auth, session.id, session.target_product_id);
  if (!enqueued) {
    await runImportInterpretation(
      await inlineRunnerContext(auth, session.id, session.target_product_id),
      { workbook },
    );
  }
  revalidatePath(`/specs/import/${session.id}`);
  redirect(`/specs/import/${session.id}`);
}

/** Shared session+decisions loader for the review-step actions. */
async function loadProposed(
  auth: Authorized,
  sessionId: string,
): Promise<{ session: ImportSessionRow; decisions: ImportDecisions } | { error: string }> {
  const session = await getImportSession(auth.supabase, sessionId);
  if (!session) return { error: 'Import session not found.' };
  if (session.status !== 'proposed') {
    return { error: `This import is ${session.status} — review is closed.` };
  }
  if (!session.interpreted_structure) return { error: 'This import has no proposal yet.' };
  return { session, decisions: parseDecisions(session) };
}

/**
 * F8.5 — the review forms feed user-controlled names/categories into the
 * decisions object; re-validate it through the schema at the WRITE boundary
 * (not only on read) so an over-long or malformed entry can never be persisted
 * to `import_sessions.decisions`.
 */
function validateDecisions(decisions: ImportDecisions): ImportDecisions | null {
  const parsed = importDecisionsSchema.safeParse(decisions);
  return parsed.success ? parsed.data : null;
}

const DECISIONS_INVALID =
  'A review entry was too long or invalid — shorten any renamed names/categories and retry.';

/** Structural review (F7.4 step 1): skip/rename components. */
export async function saveStructuralDecisionsAction(
  _prev: ImportFormState,
  formData: FormData,
): Promise<ImportFormState> {
  const parsed = z.object({ sessionId: z.string().uuid() }).safeParse({
    sessionId: formData.get('sessionId'),
  });
  if (!parsed.success) return { error: 'Invalid session.' };

  const auth = await authorize();
  if ('error' in auth) return { error: auth.error };
  const loaded = await loadProposed(auth, parsed.data.sessionId);
  if ('error' in loaded) return { error: loaded.error };

  const normalized = loaded.session.interpreted_structure!.normalized;
  const decisions = loaded.decisions;
  for (const component of normalized.components) {
    const skip = formData.get(`skip:${component.key}`) === 'on';
    const name = String(formData.get(`name:${component.key}`) ?? '').trim();
    decisions.components[component.key] = {
      ...(skip ? { skip: true } : {}),
      ...(name && name !== component.name ? { name } : {}),
    };
  }
  const safe = validateDecisions(decisions);
  if (!safe) return { error: DECISIONS_INVALID };
  await updateImportSession(auth.supabase, loaded.session.id, {
    decisions: safe,
    userId: auth.userId,
  });
  revalidatePath(`/specs/import/${loaded.session.id}`);
  redirect(`/specs/import/${loaded.session.id}?step=fields`);
}

/** Field-level review (F7.4 step 2): skip/rename/re-unit/re-categorise. */
export async function saveFieldDecisionsAction(
  _prev: ImportFormState,
  formData: FormData,
): Promise<ImportFormState> {
  const parsed = z.object({ sessionId: z.string().uuid() }).safeParse({
    sessionId: formData.get('sessionId'),
  });
  if (!parsed.success) return { error: 'Invalid session.' };

  const auth = await authorize();
  if ('error' in auth) return { error: auth.error };
  const loaded = await loadProposed(auth, parsed.data.sessionId);
  if ('error' in loaded) return { error: loaded.error };

  const normalized = loaded.session.interpreted_structure!.normalized;
  const decisions = loaded.decisions;
  const allFields = [
    ...normalized.productFields,
    ...normalized.components.flatMap((c) => c.fields),
  ];
  for (const field of allFields) {
    // Fields of skipped components aren't rendered — leave their decisions be.
    if (!formData.has(`present:${field.key}`)) continue;
    const include = formData.get(`include:${field.key}`) === 'on';
    const name = String(formData.get(`name:${field.key}`) ?? '').trim();
    const unit = formData.get(`unit:${field.key}`);
    const category = String(formData.get(`category:${field.key}`) ?? '').trim();
    const decision: ImportDecisions['fields'][string] = {};
    if (!include) decision.skip = true;
    if (name && name !== field.name) decision.name = name;
    if (unit !== null && field.unitId !== null) {
      const unitId = String(unit);
      if (unitId !== field.unitId) decision.unitId = unitId === '' ? null : unitId;
    }
    if (category && category !== field.category) decision.category = category;
    decisions.fields[field.key] = decision;
  }
  const safe = validateDecisions(decisions);
  if (!safe) return { error: DECISIONS_INVALID };
  await updateImportSession(auth.supabase, loaded.session.id, {
    decisions: safe,
    userId: auth.userId,
  });
  revalidatePath(`/specs/import/${loaded.session.id}`);
  redirect(`/specs/import/${loaded.session.id}?step=validate`);
}

/**
 * F7.6 — commit: recompute the plan from stored interpretation + decisions
 * against LIVE state, Zod-validate every applied value (the one-schema rule —
 * nothing reaches the RPC unvalidated), persist the final plan for audit,
 * then apply atomically via the 0015 RPC and land on the product.
 */
export async function commitImportAction(
  _prev: ImportFormState,
  formData: FormData,
): Promise<ImportFormState> {
  const parsed = z.object({ sessionId: z.string().uuid() }).safeParse({
    sessionId: formData.get('sessionId'),
  });
  if (!parsed.success) return { error: 'Invalid session.' };

  const auth = await authorize();
  if ('error' in auth) return { error: auth.error };
  const loaded = await loadProposed(auth, parsed.data.sessionId);
  if ('error' in loaded) return { error: loaded.error };

  const { plan } = await recomputePlan(
    auth.supabase,
    auth.workspace.id,
    loaded.session,
    loaded.decisions,
  );
  try {
    validatePlanValues(plan.mutations);
  } catch (e) {
    return {
      error: `A proposed value didn’t validate: ${e instanceof Error ? e.message : 'unknown'} — adjust the field review and retry.`,
    };
  }
  await updateImportSession(auth.supabase, loaded.session.id, {
    proposedMutations: plan.mutations,
    decisions: loaded.decisions,
    userId: auth.userId,
  });

  let productId: ProductId;
  try {
    productId = await commitImportSession(auth.supabase, loaded.session.id);
  } catch (e) {
    // F8.5 — commit rule violations (P0001) are author-written and safe to
    // show; any other failure stays generic so no DB internals leak.
    return { error: e instanceof DbRuleError ? e.message : 'Commit failed — nothing was applied.' };
  }

  // G6.2b — ONE batch propagation for the whole session: cascade every changed
  // value into citing documents' working copies and coalesce prose review items
  // per (document, section, assignee). Durable-first (G1.2): with
  // `TRIGGER_SECRET_KEY` the `propagate-spec-change` task does the work on
  // Trigger.dev's compute; otherwise it runs inline. Best-effort either way —
  // values are committed and staleness still reads correctly, so a propagation
  // (or enqueue) hiccup must not fail the commit. Only existing fields whose
  // value moved (`set_value`) can have stale references; newly created fields
  // are cited by nothing yet.
  const changedFieldIds = plan.mutations
    .filter((m): m is Extract<PlannedMutation, { kind: 'set_value' }> => m.kind === 'set_value')
    .map((m) => m.fieldId as SpecFieldId);
  if (changedFieldIds.length > 0) {
    const propagationEnqueued = await triggerSpecChangePropagation({
      workspaceId: auth.workspace.id,
      changedBy: auth.userId,
      importSession: { sessionId: loaded.session.id, fieldIds: changedFieldIds },
    });
    if (!propagationEnqueued) {
      try {
        await propagateImportBatch(
          createServiceClient(),
          { workspaceId: auth.workspace.id },
          { fieldIds: changedFieldIds, changedBy: auth.userId },
        );
      } catch (e) {
        console.error('[propagate] import batch propagation failed', loaded.session.id, e);
      }
    }
  }

  revalidatePath('/specs');
  revalidatePath('/specs/releases');
  redirect(`/specs?product=${productId}`);
}

export async function discardImportAction(
  _prev: ImportFormState,
  formData: FormData,
): Promise<ImportFormState> {
  const parsed = z.object({ sessionId: z.string().uuid() }).safeParse({
    sessionId: formData.get('sessionId'),
  });
  if (!parsed.success) return { error: 'Invalid session.' };

  const auth = await authorize();
  if ('error' in auth) return { error: auth.error };
  const session = await getImportSession(auth.supabase, parsed.data.sessionId);
  if (!session) return { error: 'Import session not found.' };
  if (session.status === 'committed') return { error: 'This import is already committed.' };
  await updateImportSession(auth.supabase, session.id, {
    status: 'discarded',
    userId: auth.userId,
  });
  revalidatePath('/specs/import');
  redirect('/specs/import');
}


/** Every value the RPC will write must pass the FieldValue union (ADR-012). */
function validatePlanValues(mutations: PlannedMutation[]): void {
  for (const m of mutations) {
    if (m.kind === 'create_field' && m.value !== null) {
      parseFieldValue(m.fieldType, m.value);
    }
    if (m.kind === 'set_value') {
      parseFieldValue(m.fieldType, m.newValue);
    }
  }
}
