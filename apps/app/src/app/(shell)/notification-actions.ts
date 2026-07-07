'use server';

import { markAllNotificationsRead, markNotificationRead } from '@arther/db';
import { getSupabaseServer } from '../../lib/supabase/server';
import { isUuid } from '@arther/types';

/**
 * C3.4 — read-state actions for the notification centre. RLS scopes every write
 * to `recipient_id = auth.uid()`, so a member can only mark their own read.
 */


export async function markReadAction(notificationId: string): Promise<void> {
  if (!isUuid(notificationId)) return;
  const supabase = await getSupabaseServer();
  if (!supabase) return;
  await markNotificationRead(supabase, notificationId);
}

export async function markAllReadAction(): Promise<void> {
  const supabase = await getSupabaseServer();
  if (!supabase) return;
  await markAllNotificationsRead(supabase);
}
