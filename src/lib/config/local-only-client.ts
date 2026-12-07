'use client';

import { useLoggerStore } from '@/stores/logger-store';
import { setUserLocalOnly } from './local-only';
import {
  countDiaryRecords,
  discardAnonymousLocalData,
  ensureLocalDataOwner,
  isAnonymousLocalDiary,
} from '@/lib/auth/data-owner';

export type LeaveLocalOnlyResult =
  | { left: true }
  /** An anonymous diary would be deleted: ask the user, then retry with `discardAnonymousDiary`. */
  | { left: false; deviceOnlyRecords: number };

/**
 * Leaves Local-Only Mode without attaching an anonymous local diary to an
 * account. Standard Mode only syncs account data, so such a diary is deleted,
 * but only when it is empty or the user confirmed (`discardAnonymousDiary`).
 */
export async function leaveLocalOnlyMode(
  options: { discardAnonymousDiary?: boolean } = {}
): Promise<LeaveLocalOnlyResult> {
  if (isAnonymousLocalDiary()) {
    const deviceOnlyRecords = await countDiaryRecords();
    if (deviceOnlyRecords > 0 && !options.discardAnonymousDiary) {
      return { left: false, deviceOnlyRecords };
    }
    await discardAnonymousLocalData();
    const accountUser = useLoggerStore.getState().accountUser;
    if (accountUser) await ensureLocalDataOwner(accountUser);
  }
  await disableLocalOnlyWithSessionCheck();
  return { left: true };
}

/**
 * Turns Local-Only Mode OFF after re-checking `/api/auth/sync-session`.
 * Ensures that bypassing a `SYNC_ACCESS_KEY` lock screen in Local-Only Mode
 * cannot let background sync fire unauthenticated 401s when returning to Standard Mode.
 * Always clears the user's Local-Only flag in `finally` so offline fallback keeps working.
 */
export async function disableLocalOnlyWithSessionCheck(): Promise<void> {
  try {
    const res = await fetch('/api/auth/sync-session', {
      method: 'GET',
      cache: 'no-store',
    });
    if (res.ok) {
      const data = (await res.json()) as {
        authRequired?: boolean;
        authenticated?: boolean;
      };
      useLoggerStore
        .getState()
        .setSyncAuthLocked(Boolean(data.authRequired && !data.authenticated));
    }
  } catch {
    // Offline or unreachable: leave syncAuthLocked untouched so offline usage keeps working
  } finally {
    setUserLocalOnly(false);
  }
}
