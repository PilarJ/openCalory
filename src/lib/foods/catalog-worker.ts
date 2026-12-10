import type { FoodItem } from '@/types/nutrition';
import { catalogRowToFoodItem, type CatalogManifest } from '@/lib/foods/catalog-schema';
import { normalizeBarcode } from '@/lib/foods/dedup';
import {
  buildFtsMatchPlan,
  FTS_CANDIDATE_QUERY_SQL,
  ftsInnerCandidateLimit,
  rankCandidates,
  rowRecordToCatalogFoodRow,
  tokenizeQuery,
  type CandidateRow,
} from '@/lib/foods/fts-query';
import { initFtsRankerWasmFromUrl } from '@/lib/foods/fts-ranker-wasm';
import type { Database, SAHPoolUtil, SqlValue } from '@sqlite.org/sqlite-wasm';

export interface CatalogSyncState {
  status: 'idle' | 'syncing' | 'ready' | 'fallback';
  tier?: 'core' | 'expanded';
  foodCount?: number;
  version?: string;
  progressPct?: number;
  reason?: string;
}

export type WorkerRequestMessage =
  | { type: 'init'; manifest?: CatalogManifest }
  | { type: 'search'; requestId: number; query: string; limit?: number; region?: string }
  | { type: 'cancel'; requestId: number }
  | { type: 'barcode'; requestId: number; barcode: string }
  | { type: 'resolveLegacyIds'; requestId: number; legacyIds: string[] };

export type WorkerResponseMessage =
  | { type: 'status'; state: CatalogSyncState }
  | { type: 'searchResult'; requestId: number; items: FoodItem[] }
  | { type: 'barcodeResult'; requestId: number; item: FoodItem | null }
  | { type: 'legacyIdsResult'; requestId: number; entries: Array<[string, FoodItem]> }
  | { type: 'error'; requestId?: number; message: string };

export interface OpfsFileLike { size: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; }
export interface OpfsWritableLike { write(data: Uint8Array | string): Promise<void>; close(): Promise<void>; }
export interface OpfsSyncAccessHandleLike {
  truncate(newSize: number): void;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
}
export interface OpfsFileHandleLike {
  getFile(): Promise<OpfsFileLike>;
  createWritable?: () => Promise<OpfsWritableLike>;
  createSyncAccessHandle?: () => Promise<OpfsSyncAccessHandleLike>;
}
export interface OpfsDirectoryLike {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
  removeEntry(name: string): Promise<void>;
}

export interface SyncCatalogOptions {
  opfsRoot: OpfsDirectoryLike;
  fetchImpl?: typeof fetch;
  manifestUrl?: string;
  catalogUrl?: string;
  preloadedManifest?: CatalogManifest;
  hasExistingDb?: (manifest: CatalogManifest) => Promise<boolean> | boolean;
  importDbStream?: (
    manifest: CatalogManifest,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    onBytesRead: (bytes: number) => void
  ) => Promise<void>;
  verifyDb?: (manifest: CatalogManifest) => Promise<void> | void;
  onProgress?: (pct: number) => void;
}

export interface SyncCatalogResult { manifest: CatalogManifest; downloaded: boolean; }

const MANIFEST_FILENAME = 'catalog-manifest.json';
const DEFAULT_DB_FILENAME = 'food-catalog.db';
const DEFAULT_TMP_DB_FILENAME = 'food-catalog.tmp.db';

function isValidManifest(value: unknown): value is CatalogManifest {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<CatalogManifest>;
  return typeof v.version === 'string' && typeof v.sha256 === 'string' && typeof v.foodCount === 'number' && typeof v.rawBytes === 'number';
}

async function readStoredManifest(opfsRoot: OpfsDirectoryLike): Promise<CatalogManifest | null> {
  try {
    const parsed = JSON.parse(await (await (await opfsRoot.getFileHandle(MANIFEST_FILENAME)).getFile()).text());
    return isValidManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeBytesToOpfsFile(handle: OpfsFileHandleLike, bytes: Uint8Array): Promise<void> {
  if (typeof handle.createSyncAccessHandle === 'function') {
    const sah = await handle.createSyncAccessHandle();
    try {
      sah.truncate(0);
      if (bytes.byteLength > 0) sah.write(bytes, { at: 0 });
      sah.flush();
    } finally { sah.close(); }
    return;
  }
  if (typeof handle.createWritable === 'function') {
    const writable = await handle.createWritable();
    try { await writable.write(bytes); } finally { await writable.close(); }
    return;
  }
  throw new Error('OPFS file writing is unavailable in this browser.');
}

async function defaultHasExistingDb(opfsRoot: OpfsDirectoryLike): Promise<boolean> {
  try {
    return (await (await opfsRoot.getFileHandle(DEFAULT_DB_FILENAME)).getFile()).size > 0;
  } catch {
    return false;
  }
}

async function defaultWriteStreamToOpfs(
  opfsRoot: OpfsDirectoryLike,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onBytesRead: (bytes: number) => void
): Promise<void> {
  const tmpHandle = await opfsRoot.getFileHandle(DEFAULT_TMP_DB_FILENAME, { create: true });
  try {
    if (typeof tmpHandle.createSyncAccessHandle === 'function') {
      const sah = await tmpHandle.createSyncAccessHandle();
      try {
        sah.truncate(0);
        let offset = 0;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value?.byteLength) { sah.write(value, { at: offset }); offset += value.byteLength; onBytesRead(value.byteLength); }
        }
        sah.flush();
      } finally { sah.close(); }
    } else if (typeof tmpHandle.createWritable === 'function') {
      const tmpWritable = await tmpHandle.createWritable();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value?.byteLength) { await tmpWritable.write(value); onBytesRead(value.byteLength); }
        }
      } finally { await tmpWritable.close(); }
    } else {
      throw new Error('OPFS file writing is unavailable in this browser.');
    }

    const finalHandle = await opfsRoot.getFileHandle(DEFAULT_DB_FILENAME, { create: true });
    await writeBytesToOpfsFile(finalHandle, new Uint8Array(await (await tmpHandle.getFile()).arrayBuffer()));
  } finally {
    await opfsRoot.removeEntry(DEFAULT_TMP_DB_FILENAME).catch(() => undefined);
  }
}

async function openCatalogPayloadStream(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  const sourceReader = body.getReader();
  const initialChunks: Uint8Array[] = [];
  let initialBytes = 0;
  let reachedEof = false;

  try {
    while (initialBytes < 2) {
      const { value, done } = await sourceReader.read();
      if (done) { reachedEof = true; break; }
      if (value?.byteLength) { initialChunks.push(value); initialBytes += value.byteLength; }
    }
  } catch (err) {
    sourceReader.releaseLock();
    throw err;
  }

  const firstTwo = new Uint8Array(Math.min(2, initialBytes));
  let copied = 0;
  for (const chunk of initialChunks) {
    const take = Math.min(2 - copied, chunk.byteLength);
    if (take > 0) { firstTwo.set(chunk.subarray(0, take), copied); copied += take; }
    if (copied >= 2) break;
  }
  const isGzip = firstTwo.byteLength >= 2 && firstTwo[0] === 0x1f && firstTwo[1] === 0x8b;

  const replayStream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of initialChunks) controller.enqueue(chunk);
      if (reachedEof) { sourceReader.releaseLock(); controller.close(); }
    },
    async pull(controller) {
      while (!reachedEof) {
        try {
          const { value, done } = await sourceReader.read();
          if (done) { reachedEof = true; sourceReader.releaseLock(); controller.close(); return; }
          if (value?.byteLength) { controller.enqueue(value); return; }
        } catch (err) {
          reachedEof = true;
          sourceReader.releaseLock();
          controller.error(err);
          return;
        }
      }
    },
    cancel(reason) {
      return sourceReader.cancel(reason).finally(() => { try { sourceReader.releaseLock(); } catch { /* already released */ } });
    },
  });

  if (!isGzip) return replayStream;
  if (typeof DecompressionStream === 'undefined') {
    await replayStream.cancel().catch(() => undefined);
    throw new Error('DecompressionStream is unavailable in this browser');
  }
  return replayStream.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
}

export async function syncCatalogToOpfs(options: SyncCatalogOptions): Promise<SyncCatalogResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let remoteManifest = options.preloadedManifest;
  if (!remoteManifest) {
    const manifestRes = await fetchImpl(options.manifestUrl ?? '/api/foods/manifest');
    if (!manifestRes.ok) throw new Error(`Failed to fetch catalog manifest (${manifestRes.status})`);
    const parsed = await manifestRes.json();
    if (!isValidManifest(parsed)) throw new Error('Invalid catalog manifest payload');
    remoteManifest = parsed;
  }

  const storedManifest = await readStoredManifest(options.opfsRoot);
  const dbExists = options.hasExistingDb
    ? await options.hasExistingDb(remoteManifest)
    : await defaultHasExistingDb(options.opfsRoot);
  if (storedManifest?.sha256 === remoteManifest.sha256 && dbExists) {
    options.onProgress?.(100);
    return { manifest: remoteManifest, downloaded: false };
  }

  options.onProgress?.(5);
  const catalogRes = await fetchImpl(options.catalogUrl ?? remoteManifest.catalogUrl ?? '/api/foods/catalog');
  if (!catalogRes.ok) throw new Error(`Failed to fetch catalog archive (${catalogRes.status})`);
  if (!catalogRes.body) throw new Error('Catalog response body is not streamable');

  const reader = (await openCatalogPayloadStream(catalogRes.body)).getReader();
  let bytesWritten = 0;
  let lastReportedPct = 5;
  const totalExpected = Math.max(remoteManifest.rawBytes, 1);
  const reportBytes = (chunkLen: number) => {
    bytesWritten += chunkLen;
    const pct = Math.min(98, Math.max(5, Math.round((bytesWritten / totalExpected) * 95)));
    if (pct >= lastReportedPct + 5) { lastReportedPct = pct; options.onProgress?.(pct); }
  };

  try {
    if (options.importDbStream) await options.importDbStream(remoteManifest, reader, reportBytes);
    else await defaultWriteStreamToOpfs(options.opfsRoot, reader, reportBytes);
  } finally {
    reader.releaseLock();
  }

  if (options.verifyDb) {
    try {
      await options.verifyDb(remoteManifest);
    } catch (err) {
      if (!options.importDbStream) await options.opfsRoot.removeEntry(DEFAULT_DB_FILENAME).catch(() => undefined);
      throw err;
    }
  }

  const manifestHandle = await options.opfsRoot.getFileHandle(MANIFEST_FILENAME, { create: true });
  await writeBytesToOpfsFile(manifestHandle, new TextEncoder().encode(JSON.stringify(remoteManifest)));
  options.onProgress?.(100);
  return { manifest: remoteManifest, downloaded: true };
}

const getSahPoolDbName = (sha256: string) => `/food-catalog-${sha256.replace(/[^a-f0-9]/gi, '').slice(0, 16) || 'active'}.db`;

const WORKER_SEARCH_CACHE_MAX = 128;
const workerSearchCache = new Map<string, FoodItem[]>();

function runFtsMatchQuery(db: Database, matchExpr: string, fetchLimit: number): CandidateRow[] {
  if (!matchExpr) return [];
  try {
    return db
      .selectObjects(FTS_CANDIDATE_QUERY_SQL, [matchExpr, ftsInnerCandidateLimit(fetchLimit), fetchLimit])
      .map((r: Record<string, SqlValue>) => ({ row: rowRecordToCatalogFoodRow(r), bm25: Number(r.fts_bm25 ?? 0) }));
  } catch {
    return [];
  }
}

function searchDb(db: Database, query: string, options?: { limit?: number; region?: string }): FoodItem[] {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];

  const limit = Math.max(1, Math.min(100, Math.round(options?.limit ?? 20)));
  const cacheKey = `${tokens.join(' ')}|${limit}|${options?.region ? options.region.trim().toUpperCase() : ''}`;
  const cached = workerSearchCache.get(cacheKey);
  if (cached) {
    workerSearchCache.delete(cacheKey);
    workerSearchCache.set(cacheKey, cached);
    return cached.slice();
  }

  const fetchLimit = Math.max(limit * 5, 80);
  const candidates = new Map<string, CandidateRow>();
  const matchPlan = buildFtsMatchPlan(tokens);

  for (let i = 0; i < matchPlan.length; i++) {
    if (i > 0 && candidates.size >= 5) break;
    for (const item of runFtsMatchQuery(db, matchPlan[i], fetchLimit)) {
      const existing = candidates.get(item.row.id);
      if (!existing || item.bm25 < existing.bm25) candidates.set(item.row.id, item);
    }
  }
  if (candidates.size === 0) return [];

  const result = rankCandidates(Array.from(candidates.values()), tokens, { limit, region: options?.region })
    .map((row) => catalogRowToFoodItem(row));
  if (workerSearchCache.size >= WORKER_SEARCH_CACHE_MAX) {
    const oldest = workerSearchCache.keys().next().value;
    if (oldest !== undefined) workerSearchCache.delete(oldest);
  }
  workerSearchCache.set(cacheKey, result);
  return result.slice();
}

function lookupBarcodeInDb(db: Database, barcode: string): FoodItem | null {
  if (!barcode || typeof barcode !== 'string') return null;
  const normalized = normalizeBarcode(barcode);
  const rawDigits = barcode.replace(/\D+/g, '');
  if (!normalized && rawDigits.length < 8) return null;

  const candidates = Array.from(new Set([normalized, rawDigits].filter((v): v is string => Boolean(v && v.length >= 8))));
  if (candidates.length === 0) return null;

  const placeholders = candidates.map(() => '?').join(', ');
  const params = [...candidates, normalized ?? candidates[0]];
  const rows = db.selectObjects(
    `SELECT * FROM foods WHERE barcode IN (${placeholders}) ORDER BY CASE WHEN barcode = ? THEN 0 ELSE 1 END, accuracy_tier ASC, search_rank DESC LIMIT 1`,
    params
  );
  if (rows.length > 0) return catalogRowToFoodItem(rowRecordToCatalogFoodRow(rows[0]));

  try {
    const aliasRows = db.selectObjects(
      `SELECT f.* FROM food_barcode_aliases b JOIN foods f ON f.id = b.canonical_id WHERE b.barcode IN (${placeholders}) ORDER BY CASE WHEN b.barcode = ? THEN 0 ELSE 1 END, f.accuracy_tier ASC, f.search_rank DESC LIMIT 1`,
      params
    );
    return aliasRows.length > 0 ? catalogRowToFoodItem(rowRecordToCatalogFoodRow(aliasRows[0])) : null;
  } catch {
    return null;
  }
}

function resolveLegacyIdsInDb(db: Database, legacyIds: string[]): Array<[string, FoodItem]> {
  if (!Array.isArray(legacyIds) || legacyIds.length === 0) return [];
  const uniqueIds = Array.from(new Set(legacyIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)));
  if (uniqueIds.length === 0) return [];

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = db.selectObjects(
    `SELECT a.legacy_id, f.* FROM food_id_aliases a JOIN foods f ON f.id = a.canonical_id WHERE a.legacy_id IN (${placeholders})`,
    uniqueIds
  );
  const entries: Array<[string, FoodItem]> = [];
  for (const row of rows) {
    const legacyId = String(row.legacy_id ?? '');
    if (legacyId) entries.push([legacyId, catalogRowToFoodItem(rowRecordToCatalogFoodRow(row))]);
  }
  return entries;
}

const workerScopeGlobals = globalThis as unknown as {
  DedicatedWorkerGlobalScope?: new (...args: never[]) => unknown;
  WorkerGlobalScope?: new (...args: never[]) => unknown;
  ServiceWorkerGlobalScope?: new (...args: never[]) => unknown;
};

const isDedicatedWorker =
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function' &&
  (typeof workerScopeGlobals.DedicatedWorkerGlobalScope === 'function'
    ? self instanceof workerScopeGlobals.DedicatedWorkerGlobalScope
    : typeof workerScopeGlobals.WorkerGlobalScope === 'function' &&
      self instanceof workerScopeGlobals.WorkerGlobalScope &&
      !(typeof workerScopeGlobals.ServiceWorkerGlobalScope === 'function' && self instanceof workerScopeGlobals.ServiceWorkerGlobalScope));

if (isDedicatedWorker) {
  let activeDb: Database | null = null;
  let poolUtil: SAHPoolUtil | null = null;
  let activeDbFilename: string | null = null;
  let latestSearchRequestId = 0;
  const cancelledRequestIds = new Set<number>();

  const post = (msg: WorkerResponseMessage) => (self as unknown as { postMessage(m: WorkerResponseMessage): void }).postMessage(msg);
  const emitStatus = (state: CatalogSyncState) => post({ type: 'status', state });
  const manifestMeta = (m: CatalogManifest) => ({ tier: m.tier, foodCount: m.foodCount, version: m.version });

  const handleInit = async (preloadedManifest?: CatalogManifest) => {
    let manifest: CatalogManifest | undefined = preloadedManifest;
    try {
      if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
        emitStatus({ status: 'fallback', reason: 'OPFS (navigator.storage.getDirectory) is unavailable in this browser.' });
        return;
      }

      if (!manifest) {
        const res = await fetch('/api/foods/manifest');
        if (!res.ok) { emitStatus({ status: 'fallback', reason: `Catalog manifest unavailable (HTTP ${res.status}).` }); return; }
        const parsed = await res.json();
        if (!isValidManifest(parsed)) { emitStatus({ status: 'fallback', reason: 'Invalid catalog manifest payload.' }); return; }
        manifest = parsed;
      }

      const opfsRoot = (await navigator.storage.getDirectory()) as unknown as OpfsDirectoryLike;
      const storedManifest = await readStoredManifest(opfsRoot);
      const hasMatchingManifest = Boolean(storedManifest && storedManifest.sha256 === manifest.sha256);

      if (!hasMatchingManifest && typeof navigator.storage.estimate === 'function') {
        try {
          const estimate = await navigator.storage.estimate();
          if (typeof estimate.quota === 'number') {
            const available = Math.max(0, estimate.quota - (typeof estimate.usage === 'number' ? estimate.usage : 0));
            const required = manifest.rawBytes * 2;
            if (available < required) {
              emitStatus({ status: 'fallback', ...manifestMeta(manifest), reason: `Insufficient OPFS storage quota (${available} bytes free, need ${required} bytes).` });
              return;
            }
          }
        } catch { /* proceed cautiously */ }
      }

      emitStatus({ status: 'syncing', ...manifestMeta(manifest), progressPct: 1 });
      void initFtsRankerWasmFromUrl('/wasm/fts-ranker.wasm');

      const sqlite3Module = await import('@sqlite.org/sqlite-wasm');
      const sqlite3Init = sqlite3Module.default as unknown as (opts?: { locateFile?: (file: string) => string }) => Promise<Awaited<ReturnType<typeof sqlite3Module.default>>>;
      const sqlite3 = await sqlite3Init({ locateFile: (file) => (file.endsWith('.wasm') ? '/wasm/sqlite3.wasm' : file) });

      if (!poolUtil) {
        poolUtil = await sqlite3.installOpfsSAHPoolVfs({
          name: 'opencalory-food-catalog',
          directory: '/opencalory-sahpool',
          initialCapacity: 6,
        });
      }

      emitStatus({ status: 'syncing', ...manifestMeta(manifest), progressPct: 3 });

      const currentPool = poolUtil;
      let verifiedDb: Database | null = null;
      let verifiedDbName: string | null = null;

      const openAndVerifySahDb = (dbName: string): Database => {
        const candidate = new currentPool.OpfsSAHPoolDb(dbName);
        try {
          candidate.exec('PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000;');
          candidate.selectObjects('SELECT 1 AS ok FROM foods LIMIT 1');
          return candidate;
        } catch (err) {
          try { candidate.close(); } catch { /* ignore */ }
          try { currentPool.unlink(dbName); } catch { /* ignore */ }
          throw err;
        }
      };

      const activeManifest = manifest;
      const syncResult = await syncCatalogToOpfs({
        opfsRoot,
        preloadedManifest: activeManifest,
        catalogUrl: activeManifest.catalogUrl,
        hasExistingDb: (m) => currentPool.getFileNames().includes(getSahPoolDbName(m.sha256)),
        importDbStream: async (m, reader, onBytesRead) => {
          await currentPool.reserveMinimumCapacity(4);
          await currentPool.importDb(getSahPoolDbName(m.sha256), async () => {
            const { value, done } = await reader.read();
            if (done) return undefined;
            if (value?.byteLength) onBytesRead(value.byteLength);
            return value;
          });
        },
        verifyDb: (m) => {
          const targetName = getSahPoolDbName(m.sha256);
          verifiedDb = openAndVerifySahDb(targetName);
          verifiedDbName = targetName;
        },
        onProgress: (pct) => emitStatus({ status: 'syncing', ...manifestMeta(activeManifest), progressPct: pct }),
      });

      const nextDbName = verifiedDbName ?? getSahPoolDbName(syncResult.manifest.sha256);
      let nextDb: Database;
      if (verifiedDb) {
        nextDb = verifiedDb;
      } else {
        try {
          nextDb = openAndVerifySahDb(nextDbName);
        } catch (err) {
          await opfsRoot.removeEntry(MANIFEST_FILENAME).catch(() => undefined);
          throw err;
        }
      }

      const prevDb = activeDb;
      const prevName = activeDbFilename;
      activeDb = nextDb;
      activeDbFilename = nextDbName;
      workerSearchCache.clear();

      if (prevDb && prevDb !== nextDb) { try { prevDb.close(); } catch { /* ignore */ } }
      if (prevName && prevName !== nextDbName) { try { currentPool.unlink(prevName); } catch { /* ignore */ } }
      for (const existingName of currentPool.getFileNames()) {
        if (existingName !== nextDbName && existingName.startsWith('/food-catalog-')) {
          try { currentPool.unlink(existingName); } catch { /* ignore */ }
        }
      }

      emitStatus({ status: 'ready', ...manifestMeta(syncResult.manifest), progressPct: 100 });
    } catch (err) {
      emitStatus({
        status: 'fallback',
        ...(manifest ? manifestMeta(manifest) : {}),
        reason: err instanceof Error ? err.message : 'OPFS SQLite-WASM initialization failed',
      });
    }
  };

  self.addEventListener('message', (event: MessageEvent<WorkerRequestMessage>) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'init') { void handleInit(msg.manifest); return; }
    if (msg.type === 'cancel') {
      cancelledRequestIds.add(msg.requestId);
      if (cancelledRequestIds.size > 100) {
        const first = cancelledRequestIds.values().next().value;
        if (first !== undefined) cancelledRequestIds.delete(first);
      }
      return;
    }

    if (msg.type === 'search') {
      if (msg.requestId > latestSearchRequestId) latestSearchRequestId = msg.requestId;
      if (cancelledRequestIds.has(msg.requestId) || msg.requestId < latestSearchRequestId) {
        cancelledRequestIds.delete(msg.requestId);
        return;
      }
      if (!activeDb) { post({ type: 'error', requestId: msg.requestId, message: 'Catalog database not ready' }); return; }
      try {
        const items = searchDb(activeDb, msg.query, { limit: msg.limit, region: msg.region });
        if (cancelledRequestIds.has(msg.requestId) || msg.requestId < latestSearchRequestId) {
          cancelledRequestIds.delete(msg.requestId);
          return;
        }
        post({ type: 'searchResult', requestId: msg.requestId, items });
      } catch (err) {
        post({ type: 'error', requestId: msg.requestId, message: err instanceof Error ? err.message : 'Worker search failed' });
      }
      return;
    }

    if (msg.type === 'barcode') {
      try {
        post({ type: 'barcodeResult', requestId: msg.requestId, item: activeDb ? lookupBarcodeInDb(activeDb, msg.barcode) : null });
      } catch {
        post({ type: 'barcodeResult', requestId: msg.requestId, item: null });
      }
      return;
    }

    if (msg.type === 'resolveLegacyIds') {
      try {
        post({ type: 'legacyIdsResult', requestId: msg.requestId, entries: activeDb ? resolveLegacyIdsInDb(activeDb, msg.legacyIds) : [] });
      } catch {
        post({ type: 'legacyIdsResult', requestId: msg.requestId, entries: [] });
      }
    }
  });
}
