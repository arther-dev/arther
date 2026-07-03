'use client';

import { useEffect, useRef, useState } from 'react';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';

/**
 * G1.4 — Realtime wake signal for a generation run.
 *
 * Subscribes to postgres_changes on `generation_runs` / `generation_run_sections`
 * (migration 0034 adds them to the `supabase_realtime` publication), filtered to
 * one run, and calls `onPoke` on every event. The events are a WAKE SIGNAL only:
 * the caller re-fetches through the existing RLS-scoped server action
 * (`getRunStatusAction`); nothing from the socket payload is trusted or rendered.
 *
 * Env-gated and honest: the browser needs `NEXT_PUBLIC_SUPABASE_URL` +
 * `NEXT_PUBLIC_SUPABASE_ANON_KEY` (mirrors of the server-side values; the anon
 * key is public by design — RLS is the boundary, so F0.5's "no secret in a
 * client bundle" holds). When they're absent, or Realtime never connects, the
 * hook reports `{ live: false }` and the caller keeps today's 2s polling.
 *
 * The client comes from `@supabase/ssr`'s `createBrowserClient` (lazy dynamic
 * import, module-level singleton) rather than a bare `createClient`: it shares
 * the cookie-bound auth session that `src/lib/supabase/server.ts` (F2.3)
 * writes, so the Realtime socket carries the member's JWT — required because
 * postgres_changes respects RLS and an anon-only socket would receive nothing.
 */

// NEXT_PUBLIC_* must be read as static property accesses so Next inlines them
// into the client bundle at build time.
const REALTIME_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const REALTIME_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

let clientPromise: Promise<SupabaseClient> | null = null;

function getBrowserClient(url: string, anonKey: string): Promise<SupabaseClient> {
  clientPromise ??= import('@supabase/ssr').then(({ createBrowserClient }) =>
    createBrowserClient(url, anonKey),
  );
  return clientPromise;
}

/**
 * Pass `runId: null` to disable (e.g. once the run is terminal) — the channel
 * is torn down and `live` returns to false.
 */
export function useRunRealtime(runId: string | null, onPoke: () => void): { live: boolean } {
  const [live, setLive] = useState(false);
  // Keep the latest callback without resubscribing when it changes identity.
  const pokeRef = useRef(onPoke);
  pokeRef.current = onPoke;

  useEffect(() => {
    if (!runId || !REALTIME_URL || !REALTIME_ANON_KEY) return;

    let cancelled = false;
    let client: SupabaseClient | null = null;
    let channel: RealtimeChannel | null = null;

    void getBrowserClient(REALTIME_URL, REALTIME_ANON_KEY).then((c) => {
      if (cancelled) return;
      client = c;
      channel = c
        .channel(`generation-run-${runId}`)
        .on(
          'postgres_changes',
          { event: 'UPDATE', schema: 'public', table: 'generation_runs', filter: `id=eq.${runId}` },
          () => pokeRef.current(),
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'generation_run_sections',
            filter: `run_id=eq.${runId}`,
          },
          () => pokeRef.current(),
        )
        .on(
          'postgres_changes',
          {
            event: 'INSERT',
            schema: 'public',
            table: 'generation_run_sections',
            filter: `run_id=eq.${runId}`,
          },
          () => pokeRef.current(),
        )
        .subscribe((status) => {
          // CHANNEL_ERROR / TIMED_OUT / CLOSED all drop `live`, restoring the
          // caller's fast-poll fallback.
          if (!cancelled) setLive(status === 'SUBSCRIBED');
        });
    });

    return () => {
      cancelled = true;
      setLive(false);
      if (client && channel) void client.removeChannel(channel);
    };
  }, [runId]);

  return { live };
}
