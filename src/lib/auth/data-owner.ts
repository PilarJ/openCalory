import { db } from '@/lib/db/opencalory-db';
import {
  DIRTY_SYNC_KEY,
  MIGRATED_KEY,
  PENDING_REPLACE_SYNC_KEY,
  withoutCentralSync,
} from '@/lib/db/cloud-sync';
import {
  ANONYMOUS_LOCAL_OWNER,
  DATA_OWNER_KEY,
  readLocalOwnerMarker,
} from './local-owner-marker';

export { ANONYMOUS_LOCAL_OWNER, DATA_OWNER_KEY, isAnonymousLocalDiary } from './local-owner-marker';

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

const OWNER_LOCK_NAME = 'opencalory-data-owner';
let ownerChangeQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs an owner change exclusively: across tabs through the Web Locks API,
 * and within this page through a queue (also the fallback without Web Locks).
 * Every change of the diary owner goes through it, so two changes never
 * interleave and each can trust the marker it re-reads inside.
 */
function withOwnerLock<T>(task: () => Promise<T>): Promise<T> {
  const queued = ownerChangeQueue.then(async (): Promise<T> => {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    return locks ? await locks.request(OWNER_LOCK_NAME, task) : await task();
  });
  ownerChangeQueue = queued.catch(() => undefined);
  return queued;
}

/** Wipes every local table and the sync bookkeeping of the previous owner. */
export function clearLocalUserData(): Promise<void> {
  return withOwnerLock(wipeLocalUserData);
}

async function wipeLocalUserData(): Promise<void> {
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
export function ensureLocalDataOwner(user: DataOwnerUser): Promise<boolean> {
  return withOwnerLock(() => assignLocalDataOwner(user));
}

async function assignLocalDataOwner(user: DataOwnerUser): Promise<boolean> {
  const store = storage();
  const previousOwner = readLocalOwnerMarker();
  if (previousOwner === user.id) return false;

  const inheritsLegacyData = previousOwner === null && user.role === 'admin';
  if (!inheritsLegacyData) await wipeLocalUserData();
  store?.setItem(DATA_OWNER_KEY, user.id);
  return !inheritsLegacyData;
}

/**
 * The account id the local diary belongs to, or null when it belongs to no
 * account (single-user era data, or an anonymous local diary). Data with an
 * account owner may only be shown after the server confirms that account.
 */
export function getLocalAccountOwner(): string | null {
  const owner = readLocalOwnerMarker();
  return owner === ANONYMOUS_LOCAL_OWNER ? null : owner;
}

/**
 * Starts an empty local diary that belongs to no account. Another account's
 * local data is wiped first (never pushed to the server); a diary without an
 * account owner is kept.
 */
export function startAnonymousLocalData(): Promise<void> {
  return withOwnerLock(beginAnonymousLocalData);
}

async function beginAnonymousLocalData(): Promise<void> {
  if (getLocalAccountOwner() === null) {
    // Single-user era diary: keep it unmarked so the first admin can still
    // inherit it. An empty diary has nothing to inherit, so entries added from
    // now on are marked as anonymous.
    if (readLocalOwnerMarker() === null && (await countDiaryRecords()) === 0) {
      // Re-check at write time: another tab may have assigned an owner while
      // the records were being counted, and that owner must not be overwritten.
      if (readLocalOwnerMarker() === null) storage()?.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
    }
    return;
  }
  await wipeLocalUserData();
  storage()?.setItem(DATA_OWNER_KEY, ANONYMOUS_LOCAL_OWNER);
}

/** Tables holding what the user entered (the food cache is re-downloadable). */
const DIARY_TABLES = ['foodLogs', 'customRecipes', 'userGoals', 'weightLogs', 'pinnedFoods'] as const;

/** Number of records the user entered into the local diary. */
export async function countDiaryRecords(): Promise<number> {
  const counts = await Promise.all(DIARY_TABLES.map((name) => db.table(name).count()));
  return counts.reduce((sum, count) => sum + count, 0);
}

/** Local changes the server may not have yet (failed push, never migrated). */
function hasUnsyncedChanges(): boolean {
  const store = storage();
  return (
    store?.getItem(DIRTY_SYNC_KEY) === '1' ||
    store?.getItem(PENDING_REPLACE_SYNC_KEY) === '1' ||
    store?.getItem(MIGRATED_KEY) !== '1'
  );
}

/**
 * How many diary records exist only on this device and would be deleted if
 * the local data switched to `nextOwner` (null: an anonymous local diary).
 * UI must explain this and let the user cancel before such a switch.
 */
export async function countDeviceOnlyRecords(nextOwner: DataOwnerUser | null): Promise<number> {
  const previousOwner = readLocalOwnerMarker();
  if (previousOwner === ANONYMOUS_LOCAL_OWNER) {
    // Kept by a new anonymous diary, deleted by any account.
    return nextOwner === null ? 0 : countDiaryRecords();
  }
  if (nextOwner === null && previousOwner === null) return 0; // kept
  if (nextOwner !== null) {
    if (previousOwner === nextOwner.id) return 0;
    if (previousOwner === null && nextOwner.role === 'admin') return 0; // inherited
  }
  return hasUnsyncedChanges() ? countDiaryRecords() : 0;
}

/**
 * Device-only records that registering a new account is known to delete
 * before the account exists: a new account never owns a diary that already
 * belongs to an account. Single-user (no owner) data returns 0 here because
 * the first account (admin) inherits it; only the server knows the new role,
 * so that case is checked with `countDeviceOnlyRecords` after registration.
 */
export async function countRecordsLostByRegistering(): Promise<number> {
  const previousOwner = readLocalOwnerMarker();
  if (previousOwner === null) return 0;
  if (previousOwner === ANONYMOUS_LOCAL_OWNER) return countDiaryRecords();
  return hasUnsyncedChanges() ? countDiaryRecords() : 0;
}

/**
 * Deletes an anonymous local diary (after the user confirmed it). Leaves
 * account-owned data untouched.
 */
export async function discardAnonymousLocalData(): Promise<void> {
  if (readLocalOwnerMarker() !== ANONYMOUS_LOCAL_OWNER) return;
  await clearLocalUserData();
}
