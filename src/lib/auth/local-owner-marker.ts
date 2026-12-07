/**
 * The localStorage marker that records which account the browser's IndexedDB
 * diary belongs to. Kept in its own module so the sync layer can read it
 * without importing `data-owner` (which imports the sync layer).
 */
export const DATA_OWNER_KEY = 'opencalory_data_owner';

/**
 * Owner marker for a local diary started without an account ("Continue in
 * Local-Only Mode" on the sign-in gate). Never a real account id, so no
 * account inherits it as legacy data.
 */
export const ANONYMOUS_LOCAL_OWNER = ':anonymous-local';

export function readLocalOwnerMarker(): string | null {
  try {
    return typeof window === 'undefined'
      ? null
      : window.localStorage.getItem(DATA_OWNER_KEY);
  } catch {
    return null;
  }
}

/**
 * True while the local diary belongs to no account. Such a diary must never
 * reach the server: syncing it would attach it to whoever is signed in.
 */
export function isAnonymousLocalDiary(): boolean {
  return readLocalOwnerMarker() === ANONYMOUS_LOCAL_OWNER;
}
