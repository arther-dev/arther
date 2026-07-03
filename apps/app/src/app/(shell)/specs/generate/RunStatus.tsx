'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  isTerminalRunStatus,
  shouldOpenEditorOnCompletion,
  shouldPollRun,
  summarizeRunProgress,
} from '@arther/types';
import { getRunStatusAction, retrySectionAction } from './actions';
import type { RunStatusView } from './run-status';
import { useRunRealtime } from './useRunRealtime';

/**
 * G2.8 — the live generation-status surface. Renders a run's section-by-section
 * progress and keeps it advancing without a manual refresh. Two signals drive
 * the refresh, both funnelled through the same RLS-scoped server action
 * (`getRunStatusAction` — socket payloads are never trusted or rendered):
 *
 *  - G1.4 Realtime wake signal (`useRunRealtime`): a postgres_changes event on
 *    the run or its sections triggers an immediate re-read. Env-gated on the
 *    NEXT_PUBLIC Supabase keys; a "Live" dot shows while connected.
 *  - Polling: every 2s when Realtime isn't connected (today's behavior,
 *    unchanged fallback), relaxed to a 15s safety net while it is.
 *
 * When a run the user is *watching* finishes successfully, it opens straight into
 * the editor — "opens into the editor on completion". Revisiting an
 * already-finished run just shows the result, with the editor one click away.
 */
const POLL_MS = 2000; // Realtime absent — polling is the only signal.
const LIVE_POLL_MS = 15000; // Realtime connected — poll is just a safety net.

const HEADING: Record<RunStatusView['status'], string> = {
  succeeded: 'Draft created',
  partial: 'Draft created — some sections need attention',
  failed: 'Generation failed',
  running: 'Generating…',
  queued: 'Generation queued',
  cancelled: 'Generation cancelled',
};

export function RunStatus({
  runId,
  productName,
  productHref,
  initial,
}: {
  runId: string;
  productName: string;
  productHref: string;
  initial: RunStatusView;
}) {
  const router = useRouter();
  const [view, setView] = useState<RunStatusView>(initial);
  // G2.6 — which section is retrying (one at a time), and the last retry error.
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  // Were we watching a live run when the surface mounted? Only then do we open
  // the editor on completion — revisiting a finished run must not yank the user.
  const watchedRef = useRef(!isTerminalRunStatus(initial.status));

  const refresh = useCallback(async () => {
    const next = await getRunStatusAction(runId);
    if (next) setView(next);
  }, [runId]);

  // G1.4 — Realtime poke → immediate re-read through the server action. The
  // subscription tears down once the run is terminal (runId → null).
  const { live } = useRunRealtime(shouldPollRun(view.status) ? runId : null, refresh);

  async function retrySection(sectionId: string) {
    setRetryingId(sectionId);
    setRetryError(null);
    try {
      const result = await retrySectionAction(runId, sectionId);
      if (result.view) setView(result.view);
      if (!result.ok) setRetryError(result.error ?? 'Could not retry the section.');
    } finally {
      setRetryingId(null);
    }
  }

  useEffect(() => {
    if (shouldOpenEditorOnCompletion({ watched: watchedRef.current, status: view.status, documentId: view.documentId })) {
      router.push(`/documents/${view.documentId}/edit`);
      return;
    }
    if (!shouldPollRun(view.status)) return;

    let active = true;
    const id = setInterval(async () => {
      const next = await getRunStatusAction(runId);
      if (active && next) setView(next);
    }, live ? LIVE_POLL_MS : POLL_MS);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [view.status, view.documentId, runId, router, live]);

  const progress = summarizeRunProgress(view.sections);
  const { status } = view;

  return (
    <main className="import-canvas">
      <h1 className="specs-title">{HEADING[status]}</h1>

      {status === 'queued' ? (
        <p className="ui-field__error">
          Generation isn’t provisioned in this environment — set ANTHROPIC_API_KEY (PROVISIONING.md)
          and generate again.
        </p>
      ) : status === 'failed' || status === 'cancelled' ? (
        <p className="ui-field__error">{view.error ?? 'Generation did not complete.'}</p>
      ) : (
        <p className="specs-grid__meta" aria-live="polite">
          {progress.byStatus.succeeded} of {progress.total} section
          {progress.total === 1 ? '' : 's'} generated for <strong>{productName}</strong> (
          {progress.percentComplete}%)
          {status === 'succeeded' || status === 'partial'
            ? ' — the draft is saved.'
            : status === 'running'
              ? '…'
              : '.'}
          {live && status === 'running' ? (
            <span title="Realtime connected — updates arrive instantly"> · ● Live</span>
          ) : null}
        </p>
      )}

      {retryError ? (
        <p className="ui-field__error" role="status">
          {retryError}
        </p>
      ) : null}

      <ol className="specs-form" aria-label="Sections">
        {view.sections.map((s) => (
          <li key={s.id} className="specs-form--row">
            {s.name}
            <span className={`import-status import-status--${s.status}`}>{s.status}</span>
            {s.error ? <span className="specs-grid__meta">{s.error}</span> : null}
            {status === 'partial' && view.documentId && s.status === 'failed' ? (
              <button
                type="button"
                className="ui-btn ui-btn--ghost"
                disabled={retryingId !== null}
                onClick={() => retrySection(s.id)}
              >
                {retryingId === s.id ? 'Retrying…' : 'Retry section'}
              </button>
            ) : null}
          </li>
        ))}
      </ol>

      {view.documentId ? (
        <p className="specs-form--row">
          <Link className="ui-btn ui-btn--primary" href={`/documents/${view.documentId}/edit`}>
            Open in editor
          </Link>
          <Link className="ui-btn ui-btn--ghost" href={`/documents/${view.documentId}`}>
            View document
          </Link>
        </p>
      ) : null}

      <p className="specs-grid__meta">
        <Link href={productHref}>← Back to {productName}</Link>
      </p>
    </main>
  );
}
