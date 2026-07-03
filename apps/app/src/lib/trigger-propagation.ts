import type { PropagateSpecChangePayload } from '@arther/jobs';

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
