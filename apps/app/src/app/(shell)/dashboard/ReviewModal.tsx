'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { DashboardActionItem } from '@arther/types';
import {
  loadReviewContextAction,
  resolveReviewItemAction,
  type ReviewItemKind,
  type ReviewModalContext,
  type ReviewResolution,
} from './review-actions';

/**
 * G6.5 — the git-merge-style review modal (spec §3.6/§5.4): "what changed" (the
 * field-change diffs the propagation engine recorded) next to the thing under
 * review, with the three resolutions. Accept resolves in place; Modify resolves
 * AND deep-links to the owning editor surface (document editor for a section,
 * the product's spec view with the field selected for an override); Dismiss
 * resolves as not-actionable. Context loads lazily on open through a server
 * action — the queue itself stays a cheap list read.
 */

const DATE_FMT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

function when(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? '' : DATE_FMT.format(t);
}

function modifyHref(context: ReviewModalContext): string | null {
  if ('error' in context) return null;
  if (context.kind === 'section') return `/documents/${context.section.documentId}/edit`;
  return `/specs?product=${context.override.productId}&field=${context.override.fieldId}#field-detail`;
}

export function ReviewLauncher({ item }: { item: DashboardActionItem }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="ui-btn ui-btn--secondary ui-btn--sm" onClick={() => setOpen(true)}>
        Review
      </button>
      {open ? <ReviewModal item={item} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function ReviewModal({ item, onClose }: { item: DashboardActionItem; onClose: () => void }) {
  const router = useRouter();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [context, setContext] = useState<ReviewModalContext | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const type = item.type as ReviewItemKind;

  useEffect(() => {
    let cancelled = false;
    void loadReviewContextAction({ type, referenceId: item.referenceId }).then((ctx) => {
      if (!cancelled) setContext(ctx);
    });
    return () => {
      cancelled = true;
    };
  }, [type, item.referenceId]);

  useEffect(() => {
    dialogRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const resolve = (resolution: ReviewResolution) => {
    startTransition(async () => {
      const result = await resolveReviewItemAction({
        itemId: item.id,
        referenceId: item.referenceId,
        type,
        resolution,
      });
      if (result.error) {
        setError(result.error);
        return;
      }
      if (resolution === 'modify' && context) {
        const href = modifyHref(context);
        if (href) {
          router.push(href);
          return;
        }
      }
      onClose();
    });
  };

  const acceptLabel = type === 'override_review' ? 'Keep override' : 'Accept';
  const modifyLabel = type === 'override_review' ? 'Update in Specs' : 'Edit in document';

  return (
    <div className="dash-modal__backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={item.title}
        tabIndex={-1}
        className="dash-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dash-modal__head">
          <h2 className="dash-modal__title">{item.title}</h2>
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={onClose}>
            Close
          </button>
        </div>

        {context === null ? (
          <p className="specs-grid__meta">Loading the change context…</p>
        ) : 'error' in context ? (
          <p className="ui-field__error" role="status">
            {context.error}
          </p>
        ) : context.kind === 'section' ? (
          <>
            <p className="specs-grid__meta">
              Section <strong>{context.section.sectionName}</strong>
              {context.section.fieldCategory ? ` · ${context.section.fieldCategory}` : ''} ·{' '}
              {context.section.affectedBlockIds.length} block
              {context.section.affectedBlockIds.length === 1 ? '' : 's'} with auto-updated tokens.
              The values are current — judge whether the surrounding prose still reads true.
            </p>
            <h3 className="specs-section__title">What changed</h3>
            <ul className="dash-modal__diffs">
              {context.section.diffs.length === 0 ? (
                <li className="specs-grid__meta">No recorded field changes for this item.</li>
              ) : (
                context.section.diffs.map((d) => (
                  <li key={d.id} className="dash-modal__diff">
                    <span className="dash-modal__change">
                      {d.fieldName ?? 'Field'}: {d.oldDisplayValue ?? '—'} →{' '}
                      <strong>{d.newDisplayValue ?? '—'}</strong>
                    </span>
                    <span className="specs-grid__meta">
                      {d.componentName ? `${d.componentName} · ` : ''}
                      {when(d.changedAt)}
                    </span>
                  </li>
                ))
              )}
            </ul>
          </>
        ) : (
          <>
            <h3 className="specs-section__title">What changed</h3>
            <ul className="dash-modal__diffs">
              <li className="dash-modal__diff">
                <span className="dash-modal__change">
                  Component value: {context.override.diff?.oldDisplayValue ?? '—'} →{' '}
                  <strong>{context.override.diff?.newDisplayValue ?? '—'}</strong>
                </span>
                {context.override.diff ? (
                  <span className="specs-grid__meta">
                    {context.override.diff.componentName
                      ? `${context.override.diff.componentName} · `
                      : ''}
                    {when(context.override.diff.changedAt)}
                  </span>
                ) : null}
              </li>
              <li className="dash-modal__diff">
                <span className="dash-modal__change">
                  Your override on {context.override.fieldName ?? 'this field'}:{' '}
                  <strong>{context.override.overrideDisplay}</strong>
                </span>
                <span className="specs-grid__meta">
                  The override is not auto-updated — confirm it is still intentional.
                </span>
              </li>
            </ul>
          </>
        )}

        {error ? (
          <p className="ui-field__error" role="status">
            {error}
          </p>
        ) : null}

        <div className="dash-modal__actions">
          <button
            type="button"
            className="ui-btn ui-btn--ghost ui-btn--sm"
            disabled={pending}
            onClick={() => resolve('dismiss')}
          >
            Dismiss
          </button>
          <button
            type="button"
            className="ui-btn ui-btn--secondary ui-btn--sm"
            disabled={pending || context === null || 'error' in (context ?? {})}
            onClick={() => resolve('modify')}
          >
            {modifyLabel}
          </button>
          <button
            type="button"
            className="ui-btn ui-btn--primary ui-btn--sm"
            disabled={pending}
            onClick={() => resolve('accept')}
          >
            {acceptLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
