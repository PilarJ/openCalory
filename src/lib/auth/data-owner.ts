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

/**
 * Owner marker for a local diary started without an account ("Continue in
 * Local-Only Mode" on the sign-in gate). Never a real account id, so no
 * account inherits it as legacy data.
 */
export const ANONYMOUS_LOCAL_OWNER = ':anonymous-local';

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

/**
 * The account id the local diary belongs to, or null when it belongs to no
 * account (single-user era data, or an anonymous local diary). Data with an
 * account owner may only be shown after the server confirms that account.
 */
export function getLocalAccountOwner(): string | null {
  const owner = storage()?.getItem(DATA_OWNER_KEY) ?? null;
  return owner === ANONYMOUS_LOCAL_OWNER ? null : owner;
}

/**
 * Starts an empty local diary that belongs to no account. Another account's
 * local data is wiped first (never pushed to the server); a diary without an
 * account owner is kept.
 */
export async function startAnonymousLocalData(): Promise<void> {
  if (getLocalAccountOwner() === null) return;
  await clearLocalUserData();
  storage()?.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
}
