'use server';

import { revalidatePath } from 'next/cache';
import {
  getOverrideReviewContext,
  getSectionReviewContext,
  resolveOverrideReview,
  resolveSectionReview,
  setActionItemStatus,
  type OverrideReviewContext,
  type SectionReviewContext,
} from '@arther/db';
import { isUuid } from '@arther/types';
import { getSupabaseServer } from '../../../lib/supabase/server';

/**
 * G6.5 — the accept/modify/dismiss review flow behind the dashboard's modal.
 * Auth follows action-item-actions.ts: the user-JWT client with the 0006 RLS as
 * the guard (`sri_write`/`sori_write`/`dai_write` are editor-gated and
 * workspace-scoped, so a caller can only resolve items in a workspace they
 * edit). Resolution semantics come from the Smart Spec Tracking spec:
 *
 *   • Accept — section: "Approve section — marks the SectionReviewItem as
 *     approved without editing" (§5.4); override: "Confirmed — the override
 *     value is intentionally correct; no change made; item resolved" (§4.5).
 *   • Modify — deep-link to the owning editor surface; the underlying item
 *     resolves as the spec's edit path does: section → approved ("Edit prose …
 *     On save, the SectionReviewItem is marked approved", §5.4); override →
 *     'updated' (§4.5 "the override value has been changed").
 *   • Dismiss — "not actionable". The spec defines no distinct dismissed state
 *     for either item type, so both resolve with their no-change status
 *     (section → approved, override → confirmed) and a 'dismissed' note for the
 *     audit trail.
 */

export type ReviewItemKind = 'section_review' | 'override_review';

export type ReviewModalContext =
  | { kind: 'section'; section: SectionReviewContext }
  | { kind: 'override'; override: OverrideReviewContext }
  | { error: string };

export async function loadReviewContextAction(input: {
  type: ReviewItemKind;
  referenceId: string;
}): Promise<ReviewModalContext> {
  if (!isUuid(input.referenceId)) return { error: 'Malformed review reference.' };
  const supabase = await getSupabaseServer();
  if (!supabase) return { error: 'Not configured in this environment yet.' };
  try {
    if (input.type === 'section_review') {
      const section = await getSectionReviewContext(supabase, input.referenceId);
      return section
        ? { kind: 'section', section }
        : { error: 'This review item no longer exists.' };
    }
    const override = await getOverrideReviewContext(supabase, input.referenceId);
    return override
      ? { kind: 'override', override }
      : { error: 'This review item no longer exists.' };
  } catch {
    return { error: 'Could not load the review context.' };
  }
}

export type ReviewResolution = 'accept' | 'modify' | 'dismiss';

export interface ReviewActionResult {
  error?: string;
}

export async function resolveReviewItemAction(input: {
  /** The dashboard_action_items row. */
  itemId: string;
  /** The underlying section/override review item. */
  referenceId: string;
  type: ReviewItemKind;
  resolution: ReviewResolution;
}): Promise<ReviewActionResult> {
  if (!isUuid(input.itemId) || !isUuid(input.referenceId)) {
    return { error: 'Malformed review reference.' };
  }
  const supabase = await getSupabaseServer();
  if (!supabase) return { error: 'Not configured in this environment yet.' };
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: 'Not signed in.' };

  try {
    if (input.type === 'section_review') {
      await resolveSectionReview(supabase, {
        id: input.referenceId,
        status: 'approved',
        notes:
          input.resolution === 'dismiss'
            ? 'Dismissed from the dashboard — not actionable.'
            : input.resolution === 'modify'
              ? 'Resolved via the document editor.'
              : null,
        resolvedBy: user.id,
      });
    } else {
      await resolveOverrideReview(supabase, {
        id: input.referenceId,
        status: input.resolution === 'modify' ? 'updated' : 'confirmed',
        notes:
          input.resolution === 'dismiss' ? 'Dismissed from the dashboard — not actionable.' : null,
        resolvedBy: user.id,
      });
    }
    await setActionItemStatus(supabase, input.itemId, 'resolved');
  } catch {
    return { error: 'Could not resolve the review item — you may not have edit access.' };
  }
  revalidatePath('/dashboard');
  return {};
}
