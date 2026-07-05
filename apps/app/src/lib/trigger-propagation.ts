import type { InterpretImportPayload, PropagateSpecChangePayload } from '@arther/jobs';

/**
 * G1.2/G6.2 — hand spec-change propagation to the Trigger.dev durable
 * `propagate-spec-change` task, same lazy-SDK idiom as the generation triggers:
 * the SDK is imported lazily and only when `TRIGGER_SECRET_KEY` is present, so
 * keyless envs (CI/local) never pull it at module load. Returns whether the
 * task was actually enqueued — `false` means the caller should run the inline
 * best-effort path instead. An enqueue failure only logs; propagation is
 * best-effort behind an already-committed save/commit and must never fail it.
 */
export async function triggerSpecChangePropagation(
  payload: PropagateSpecChangePayload,
): Promise<boolean> {
  if (!process.env.TRIGGER_SECRET_KEY) return false;
  try {
    const { tasks } = await import('@trigger.dev/sdk');
    await tasks.trigger('propagate-spec-change', payload);
    return true;
  } catch (e) {
    console.error('[trigger] propagate-spec-change failed', e);
    return false;
  }
}

/**
 * F7.2 / ADR-006 — hand spreadsheet-import interpretation to the durable
 * `interpret-import` task, same lazy-SDK idiom as above. Returns the Trigger.dev
 * run handle id (recorded in `import_sessions.trigger_run_id`) or `null`, which
 * tells the caller to run the shared import runner inline instead (keyless
 * CI/local, or an enqueue failure — the parsed bytes are still in hand).
 */
export async function triggerImportInterpretation(
  payload: InterpretImportPayload,
): Promise<string | null> {
  if (!process.env.TRIGGER_SECRET_KEY) return null;
  try {
    const { tasks } = await import('@trigger.dev/sdk');
    const handle = await tasks.trigger('interpret-import', payload);
    return handle.id;
  } catch (e) {
    console.error('[trigger] interpret-import failed', e);
    return null;
  }
}
