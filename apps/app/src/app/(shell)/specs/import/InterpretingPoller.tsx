'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * F7.7 / ADR-006 — while a session sits in 'uploaded'/'interpreting' the
 * durable `interpret-import` task advances it out-of-band, so the server-
 * rendered session page would otherwise need a manual refresh. Re-render it
 * every 2s; the page stops mounting this component once the status moves on,
 * which stops the polling.
 */
export function InterpretingPoller() {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), 2000);
    return () => clearInterval(id);
  }, [router]);
  return null;
}
