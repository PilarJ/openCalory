import Dexie, {
  type DBCore, type DBCoreMutateRequest, type DBCoreMutateResponse,
  type DBCoreTable, type Middleware,
} from 'dexie';
import type { OpenCaloryDB } from './opencalory-db';
import type {
  CustomRecipe, FoodItem, FoodLogEntry, PinnedFood,
  SyncTombstone, UserGoals, WeightLogEntry,
} from '@/types/nutrition';
import type { CentralTableCounts, CentralTableName, ServerDbMode } from './server-db';
import { useLoggerStore } from '@/stores/logger-store';
import { isLocalOnlyMode } from '@/lib/config/local-only';
import { isAnonymousLocalDiary } from '@/lib/auth/local-owner-marker';

export class SyncAuthError extends Error {
  constructor(message = 'Sync authentication required') {
    super(message);
    this.name = 'SyncAuthError';
  }
}

const SYNC_TABLES = new Set<CentralTableName>(['foodLogs', 'foodsCache', 'customRecipes', 'userGoals', 'weightLogs', 'pinnedFoods']);
const ALL_DEXIE_TABLES = ['foodLogs', 'foodsCache', 'customRecipes', 'userGoals', 'weightLogs', 'pinnedFoods', 'tombstones'] as const;
export const MIGRATED_KEY = 'opencalory_central_migrated_v1';
export const DIRTY_SYNC_KEY = 'opencalory_dirty_sync';
export const PENDING_REPLACE_SYNC_KEY = 'opencalory_pending_replace_sync';

let forceEnableInTests = false;
let isHydratingFromServer = false;
/** >0 while a local-only change (e.g. wiping another account's copy) runs. */
let localOnlyChangeDepth = 0;
let tombstoneQueue: Promise<void> = Promise.resolve();
let mutationQueue: Promise<void> = Promise.resolve();
let inFlightSync: Promise<CentralSyncResult> | null = null;

export interface CentralSyncResult {
  ok: boolean; configured: boolean; mode: ServerDbMode; label: string;
  counts: CentralTableCounts; syncedAt: number;
}
interface SyncApiResponse {
  ok: boolean; configured?: boolean; mode?: ServerDbMode; label?: string;
  tables?: Partial<{
    foodLogs: FoodLogEntry[]; foodsCache: FoodItem[]; customRecipes: CustomRecipe[];
    userGoals: UserGoals[]; weightLogs: WeightLogEntry[]; pinnedFoods: PinnedFood[];
    tombstones: SyncTombstone[];
  }>;
  counts?: CentralTableCounts; error?: string;
}

const lsGet = (k: string): string | null => { try { return typeof window !== 'undefined' ? window.localStorage?.getItem(k) ?? null : null; } catch { return null; } };
const lsSet = (k: string, v: string) => { try { if (typeof window !== 'undefined') window.localStorage?.setItem(k, v); } catch { /* ignore */ } };
const lsDel = (k: string) => { try { if (typeof window !== 'undefined') window.localStorage?.removeItem(k); } catch { /* ignore */ } };

function enqueueTombstoneWork(work: () => Promise<void>): Promise<void> {
  const run = async () => { try { await Dexie.ignoreTransaction(work); } catch { /* ignore teardown */ } };
  tombstoneQueue = tombstoneQueue.then(run, run);
  return tombstoneQueue;
}

export const setCloudSyncEnabledForTests = (enabled: boolean) => { forceEnableInTests = enabled; };
// A diary without an account owner stays on this device in every mode.
export const isCloudSyncEnabled = (): boolean =>
  !isLocalOnlyMode() && !isAnonymousLocalDiary() && (forceEnableInTests || (typeof window !== 'undefined' && process.env.NODE_ENV !== 'test'));
export const isHydratingCentralDb = (): boolean => isHydratingFromServer;

/**
 * Runs `change` against IndexedDB without mirroring it to the server. Used to
 * wipe the local copy on account switch / sign-out: pushing that `clear` would
 * erase the server data of whoever is signed in now.
 */
export async function withoutCentralSync<T>(change: () => Promise<T>): Promise<T> {
  // Let mutations already queued finish first, so none of them sees the flag.
  await Promise.all([mutationQueue, tombstoneQueue]).catch(() => {});
  localOnlyChangeDepth += 1;
  try {
    return await change();
  } finally {
    localOnlyChangeDepth -= 1;
  }
}

export function pushMutationToCentralDb(payload: {
  table: CentralTableName; op: 'put' | 'delete' | 'clear';
  values?: unknown[]; keys?: string[]; deletedAt?: number;
}): Promise<void> {
  const run = async () => {
    if (isLocalOnlyMode() || isAnonymousLocalDiary()) return;
    try {
      const res = await fetch('/api/db/sync', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'mutate', ...payload }),
      });
      if (res.status === 401) { lsSet(DIRTY_SYNC_KEY, '1'); useLoggerStore.getState().setSyncAuthLocked(true); return; }
      if (!res.ok) { lsSet(DIRTY_SYNC_KEY, '1'); return; }
      if (useLoggerStore.getState().syncAuthLocked) useLoggerStore.getState().setSyncAuthLocked(false);
    } catch { lsSet(DIRTY_SYNC_KEY, '1'); }
  };
  mutationQueue = mutationQueue.then(run, run);
  return mutationQueue;
}

export async function flushPendingMutationsForTests(): Promise<void> {
  await tombstoneQueue; await mutationQueue; await tombstoneQueue; await mutationQueue;
}

export function createCentralSyncMiddleware(getDb: () => OpenCaloryDB): Middleware<DBCore> {
  return {
    stack: 'dbcore',
    name: 'CentralSyncMiddleware',
    create(downlevelCore: DBCore): Partial<DBCore> {
      return {
        table(tableName: string): DBCoreTable {
          const downlevelTable = downlevelCore.table(tableName);
          if (!SYNC_TABLES.has(tableName as CentralTableName)) return downlevelTable;
          const typedTable = tableName as CentralTableName;

          return {
            ...downlevelTable,
            async mutate(req: DBCoreMutateRequest): Promise<DBCoreMutateResponse> {
              const res = await downlevelTable.mutate(req);
              if (!isCloudSyncEnabled() || isHydratingFromServer || localOnlyChangeDepth > 0) return res;

              if (req.type === 'add' || req.type === 'put') {
                const values = Array.isArray(req.values) ? req.values.filter((_, idx) => !res.failures?.[idx]) : [];
                if (values.length > 0 && Array.isArray(req.values)) {
                  const tombIds: string[] = [];
                  for (let idx = 0; idx < req.values.length; idx++) {
                    if (res.failures?.[idx]) continue;
                    const rawVal = req.values[idx] as { id?: unknown } | undefined;
                    const recordId =
                      rawVal && typeof rawVal.id === 'string' && rawVal.id.length > 0
                        ? rawVal.id
                        : res.results?.[idx] !== undefined ? String(res.results[idx]) : null;
                    if (recordId) tombIds.push(`${typedTable}:${recordId}`);
                  }
                  if (tombIds.length > 0) void enqueueTombstoneWork(async () => { await getDb().tombstones.bulkDelete(tombIds); });
                  void pushMutationToCentralDb({ table: typedTable, op: 'put', values });
                } else if (req.type === 'put' && req.updates?.keys?.length) {
                  const updateKeys = [...req.updates.keys];
                  void enqueueTombstoneWork(async () => { await getDb().tombstones.bulkDelete(updateKeys.map((k) => `${typedTable}:${String(k)}`)); });
                  void Promise.resolve().then(async () => {
                    try {
                      const rows = (await Dexie.ignoreTransaction(() => getDb().table(typedTable).bulkGet(updateKeys))).filter(Boolean);
                      if (rows.length > 0) await pushMutationToCentralDb({ table: typedTable, op: 'put', values: rows });
                    } catch { lsSet(DIRTY_SYNC_KEY, '1'); }
                  });
                }
              } else if (req.type === 'delete') {
                const keys = (req.keys ?? []).filter((_, idx) => !res.failures?.[idx]).map(String).filter(Boolean);
                if (keys.length > 0) {
                  const deletedAt = Date.now();
                  void enqueueTombstoneWork(async () => {
                    await getDb().tombstones.bulkPut(keys.map((recordId) => ({ id: `${typedTable}:${recordId}`, tableName: typedTable, recordId, deletedAt })));
                  });
                  void pushMutationToCentralDb({ table: typedTable, op: 'delete', keys, deletedAt });
                }
              } else if (req.type === 'deleteRange') {
                void enqueueTombstoneWork(async () => {
                  await getDb().tombstones.where('tableName').equals(typedTable).delete();
                });
                void pushMutationToCentralDb({ table: typedTable, op: 'clear' });
              }
              return res;
            },
          };
        },
      };
    },
  };
}

async function runSyncWithCentralDb(dbInstance: OpenCaloryDB, options?: { forcePushMode?: 'merge' | 'replace' }): Promise<CentralSyncResult> {
  if (options?.forcePushMode === 'replace') lsSet(PENDING_REPLACE_SYNC_KEY, '1');
  await tombstoneQueue;
  await mutationQueue;

  const hasPendingReplace = lsGet(PENDING_REPLACE_SYNC_KEY) === '1';
  const effectivePushMode: 'merge' | 'replace' = options?.forcePushMode === 'replace' || hasPendingReplace ? 'replace' : 'merge';
  const needsPush = Boolean(options?.forcePushMode) || hasPendingReplace || lsGet(MIGRATED_KEY) !== '1' || lsGet(DIRTY_SYNC_KEY) === '1';

  let data: SyncApiResponse;
  if (needsPush) {
    const entries = await Promise.all(ALL_DEXIE_TABLES.map((t) => dbInstance[t].toArray()));
    const tables = Object.fromEntries(ALL_DEXIE_TABLES.map((t, i) => [t, entries[i]]));
    const res = await fetch('/api/db/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'sync', mode: effectivePushMode, tables }),
    });
    if (res.status === 401) { lsSet(DIRTY_SYNC_KEY, '1'); useLoggerStore.getState().setSyncAuthLocked(true); throw new SyncAuthError(); }
    if (!res.ok) { lsSet(DIRTY_SYNC_KEY, '1'); throw new Error(`Central DB sync failed (${res.status})`); }
    data = (await res.json()) as SyncApiResponse;
    if (!data.ok) { lsSet(DIRTY_SYNC_KEY, '1'); throw new Error(data.error || 'Central DB sync returned an error'); }
    if (data.configured) {
      lsSet(MIGRATED_KEY, '1');
      lsDel(DIRTY_SYNC_KEY);
      if (effectivePushMode === 'replace') lsDel(PENDING_REPLACE_SYNC_KEY);
    }
  } else {
    const res = await fetch('/api/db/sync', { method: 'GET', headers: { 'Cache-Control': 'no-cache' } });
    if (res.status === 401) { useLoggerStore.getState().setSyncAuthLocked(true); throw new SyncAuthError(); }
    if (!res.ok) throw new Error(`Central DB fetch failed (${res.status})`);
    data = (await res.json()) as SyncApiResponse;
    if (!data.ok) throw new Error(data.error || 'Central DB fetch returned an error');
  }

  if (useLoggerStore.getState().syncAuthLocked) useLoggerStore.getState().setSyncAuthLocked(false);

  if (!data.configured) {
    lsSet(DIRTY_SYNC_KEY, '1');
    const c = await Promise.all(ALL_DEXIE_TABLES.map((t) => dbInstance[t].count()));
    return {
      ok: true, configured: false, mode: data.mode ?? 'vercel-ephemeral', label: data.label ?? 'Ephemeral (/tmp)',
      counts: { foodLogs: c[0], foodsCache: c[1], customRecipes: c[2], userGoals: c[3], weightLogs: c[4], pinnedFoods: c[5], tombstones: c[6] },
      syncedAt: Date.now(),
    };
  }

  const incoming = data.tables ?? {};
  const dexieTables = ALL_DEXIE_TABLES.map((t) => dbInstance[t]);
  isHydratingFromServer = true;
  try {
    await dbInstance.transaction('rw', dexieTables, async () => {
      await Promise.all(dexieTables.map((t) => t.clear()));
      for (const t of ALL_DEXIE_TABLES) {
        const rows = incoming[t];
        if (rows && rows.length > 0) await (dbInstance[t] as unknown as { bulkPut(r: unknown[]): Promise<unknown> }).bulkPut(rows);
      }
    });
  } finally {
    isHydratingFromServer = false;
  }

  return {
    ok: true, configured: Boolean(data.configured), mode: data.mode ?? 'local-sqlite', label: data.label ?? 'Central Database',
    counts: data.counts ?? {
      foodLogs: incoming.foodLogs?.length ?? 0, foodsCache: incoming.foodsCache?.length ?? 0,
      customRecipes: incoming.customRecipes?.length ?? 0, userGoals: incoming.userGoals?.length ?? 0,
      weightLogs: incoming.weightLogs?.length ?? 0, pinnedFoods: incoming.pinnedFoods?.length ?? 0,
      tombstones: incoming.tombstones?.length ?? 0,
    },
    syncedAt: Date.now(),
  };
}

export async function syncWithCentralDb(dbInstance: OpenCaloryDB, options?: { forcePushMode?: 'merge' | 'replace' }): Promise<CentralSyncResult> {
  if (isAnonymousLocalDiary()) {
    // Pushing (or pulling into) a diary that belongs to no account would
    // attach it to whoever is signed in.
    throw new Error('This local diary belongs to no account and is never synced.');
  }
  if (options?.forcePushMode === 'replace') lsSet(PENDING_REPLACE_SYNC_KEY, '1');
  if (inFlightSync && !options?.forcePushMode) return inFlightSync;
  if (inFlightSync && options?.forcePushMode) await inFlightSync.catch(() => {});
  const promise = runSyncWithCentralDb(dbInstance, options).finally(() => { if (inFlightSync === promise) inFlightSync = null; });
  inFlightSync = promise;
  return promise;
}
