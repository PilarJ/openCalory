import { db } from '@/lib/db/opencalory-db';
import {
  DIRTY_SYNC_KEY,
  MIGRATED_KEY,
  PENDING_REPLACE_SYNC_KEY,
  withoutCentralSync,
} from '@/lib/db/cloud-sync';

/**
 * Which account the browser's IndexedDB data belongs to. On a shared device
 * the local diary must not leak to (or be pushed under) another account.
 */
export const DATA_OWNER_KEY = 'opencalory_data_owner';

const SYNC_STATE_KEYS = [MIGRATED_KEY, DIRTY_SYNC_KEY, PENDING_REPLACE_SYNC_KEY];

export interface DataOwnerUser {
  id: string;
  role: 'admin' | 'user';
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** Wipes every local table and the sync bookkeeping of the previous owner. */
export async function clearLocalUserData(): Promise<void> {
  await withoutCentralSync(() =>
    db.transaction('rw', db.tables, async () => {
      await Promise.all(db.tables.map((table) => table.clear()));
    })
  );
  const store = storage();
  for (const key of [...SYNC_STATE_KEYS, DATA_OWNER_KEY]) store?.removeItem(key);
}

/**
 * Makes the local data belong to `user`. Returns true when the data of
 * another owner was cleared.
 * - Same owner as before: nothing changes.
 * - No owner recorded yet (data from the single-user era): the admin, who
 *   took over the server's legacy data, inherits it; anyone else starts empty.
 * - Different owner: local data is cleared.
 */
export async function ensureLocalDataOwner(user: DataOwnerUser): Promise<boolean> {
  const store = storage();
  const previousOwner = store?.getItem(DATA_OWNER_KEY) ?? null;
  if (previousOwner === user.id) return false;

  const inheritsLegacyData = previousOwner === null && user.role === 'admin';
  if (!inheritsLegacyData) await clearLocalUserData();
  store?.setItem(DATA_OWNER_KEY, user.id);
  return !inheritsLegacyData;
}
