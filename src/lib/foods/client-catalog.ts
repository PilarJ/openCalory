import type { FoodItem } from '@/types/nutrition';
import type { CatalogManifest } from '@/lib/foods/catalog-schema';
import { normalizeBarcode } from '@/lib/foods/dedup';
import { sanitizeFtsQuery } from '@/lib/foods/fts-query';
import type { CatalogSyncState, WorkerRequestMessage, WorkerResponseMessage } from '@/lib/foods/catalog-worker';

export type { CatalogSyncState };

export interface WorkerLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message' | 'error', listener: (ev: never) => void): void;
  removeEventListener(type: 'message' | 'error', listener: (ev: never) => void): void;
  terminate(): void;
}
export interface StorageManagerLike {
  getDirectory?: () => Promise<unknown>;
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
}
export interface OpfsQuotaCheckResult { ok: boolean; reason?: string; availableBytes?: number; requiredBytes: number; }
export interface ClientCatalogDeps { fetchImpl?: typeof fetch; storage?: StorageManagerLike | null; createWorker?: () => WorkerLike; }
export interface ClientCatalogController {
  init(): void;
  initIfCached(): Promise<boolean>;
  retry(): void;
  getState(): CatalogSyncState;
  subscribe(cb: (state: CatalogSyncState) => void): () => void;
  search(query: string, options?: { limit?: number; region?: string; signal?: AbortSignal }): Promise<{ items: FoodItem[]; source: 'opfs' | 'server' }>;
  lookupBarcode(barcode: string): Promise<FoodItem | null>;
  resolveLegacyIds(legacyIds: string[]): Promise<Map<string, FoodItem>>;
  dispose(): void;
}

const OPFS_UNAVAILABLE_MSG = 'OPFS (navigator.storage.getDirectory) is unavailable in this browser.';

export async function checkOpfsQuota(manifestRawBytes: number, storage?: StorageManagerLike | null): Promise<OpfsQuotaCheckResult> {
  const requiredBytes = Math.max(0, manifestRawBytes) * 2;
  const resolved = storage !== undefined ? storage : typeof navigator !== 'undefined' ? ((navigator.storage as StorageManagerLike | undefined) ?? null) : null;
  if (!resolved || typeof resolved.getDirectory !== 'function') return { ok: false, reason: OPFS_UNAVAILABLE_MSG, requiredBytes };
  if (typeof resolved.estimate === 'function') {
    try {
      const est = await resolved.estimate();
      if (typeof est?.quota === 'number') {
        const availableBytes = Math.max(0, est.quota - (typeof est.usage === 'number' ? est.usage : 0));
        return availableBytes < requiredBytes
          ? { ok: false, reason: `Insufficient OPFS storage quota (${availableBytes} bytes free, need ${requiredBytes} bytes).`, availableBytes, requiredBytes }
          : { ok: true, availableBytes, requiredBytes };
      }
      return { ok: true, requiredBytes };
    } catch {
      return { ok: false, reason: 'Unable to estimate OPFS storage quota.', requiredBytes };
    }
  }
  return { ok: true, requiredBytes };
}

function isValidCatalogManifest(v: unknown): v is CatalogManifest {
  const p = v as Partial<CatalogManifest> | null;
  return Boolean(p && typeof p === 'object' && typeof p.version === 'string' && typeof p.sha256 === 'string' && typeof p.rawBytes === 'number');
}

async function readCachedManifestFromOpfs(storage: StorageManagerLike | null): Promise<CatalogManifest | null> {
  if (!storage || typeof storage.getDirectory !== 'function') return null;
  try {
    const root = (await storage.getDirectory()) as { getFileHandle?: (n: string) => Promise<{ getFile?: () => Promise<{ text: () => Promise<string> }> }> } | null;
    const handle = await root?.getFileHandle?.('catalog-manifest.json');
    const raw = await (await handle?.getFile?.())?.text();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return isValidCatalogManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function createDefaultBrowserWorker(manifest?: CatalogManifest): WorkerLike {
  const version = process.env.NEXT_PUBLIC_CATALOG_WORKER_HASH?.trim() || manifest?.sha256?.replace(/[^a-f0-9]/gi, '').slice(0, 12);
  const url = version ? `/wasm/catalog-worker.js?v=${encodeURIComponent(version)}` : '/wasm/catalog-worker.js';
  return new Worker(url, { type: 'module' }) as unknown as WorkerLike;
}

export function createClientCatalogController(deps: ClientCatalogDeps = {}): ClientCatalogController {
  let state: CatalogSyncState = { status: 'idle' };
  const listeners = new Set<(next: CatalogSyncState) => void>();
  let worker: WorkerLike | null = null;
  let lastManifest: CatalogManifest | null = null;
  let initWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let initialized = false;
  let initGeneration = 0;
  let disposed = false;
  let nextRequestId = 1;
  let latestSearchRequestId = 0;

  const pendingSearches = new Map<number, {
    resolve: (res: { items: FoodItem[]; source: 'opfs' | 'server' }) => void;
    query: string;
    options?: { limit?: number; region?: string; signal?: AbortSignal };
    cleanupAbort?: () => void;
  }>();
  const pendingBarcodes = new Map<number, (item: FoodItem | null) => void>();
  const pendingLegacyIds = new Map<number, (entries: Map<string, FoodItem>) => void>();

  const getFetch = (): typeof fetch => deps.fetchImpl ?? globalThis.fetch;
  const getStorage = (): StorageManagerLike | null =>
    deps.storage !== undefined ? deps.storage : typeof navigator !== 'undefined' && navigator.storage ? (navigator.storage as unknown as StorageManagerLike) : null;

  const clearInitWatchdog = () => { if (initWatchdogTimer !== null) { clearTimeout(initWatchdogTimer); initWatchdogTimer = null; } };
  const cleanupWorker = () => {
    if (!worker) return;
    const current = worker;
    worker = null;
    try {
      current.removeEventListener('message', handleWorkerMessage as (ev: never) => void);
      current.removeEventListener('error', handleWorkerError as (ev: never) => void);
      current.terminate();
    } catch { /* ignore */ }
  };

  const armWatchdog = (timeoutMs: number, message: string) => {
    clearInitWatchdog();
    if (deps.createWorker || disposed) return;
    initWatchdogTimer = setTimeout(() => {
      initWatchdogTimer = null;
      if (!disposed && state.status === 'syncing') handleWorkerError({ message });
    }, timeoutMs);
  };

  const setState = (next: CatalogSyncState) => {
    if (disposed) return;
    state = next;
    for (const cb of listeners) { try { cb(state); } catch { /* isolate */ } }
  };

  const getEnvBlocker = (): string | null => {
    const storage = getStorage();
    if (!storage || typeof storage.getDirectory !== 'function') return OPFS_UNAVAILABLE_MSG;
    if (!deps.createWorker && typeof Worker === 'undefined') return 'Web Workers are unavailable in this environment.';
    return null;
  };

  const searchServerFallback = async (
    query: string, options?: { limit?: number; region?: string; signal?: AbortSignal }
  ): Promise<{ items: FoodItem[]; source: 'server' }> => {
    const trimmed = query.trim();
    if (!trimmed || options?.signal?.aborted) return { items: [], source: 'server' };
    const params = new URLSearchParams({ q: trimmed });
    if (options?.limit != null) params.set('limit', String(options.limit));
    if (options?.region) params.set('region', options.region);
    try {
      const res = await getFetch()(`/api/foods/search?${params.toString()}`, { signal: options?.signal });
      if (!res.ok) return { items: [], source: 'server' };
      const data = (await res.json()) as { items?: FoodItem[] };
      return { items: Array.isArray(data?.items) ? data.items : [], source: 'server' };
    } catch {
      return { items: [], source: 'server' };
    }
  };

  const lookupBarcodeServerFallback = async (barcode: string): Promise<FoodItem | null> => {
    const normalized = normalizeBarcode(barcode);
    const rawDigits = barcode.replace(/\D+/g, '');
    const code = normalized ?? (rawDigits.length >= 8 && rawDigits.length <= 14 ? rawDigits : null);
    if (!code) return null;
    try {
      const res = await getFetch()(`/api/foods/barcode/${encodeURIComponent(code)}`);
      if (!res.ok) return null;
      return ((await res.json()) as { item?: FoodItem | null })?.item ?? null;
    } catch {
      return null;
    }
  };

  const drainPending = (fallbackToServer: boolean) => {
    for (const [id, pending] of pendingSearches.entries()) {
      pendingSearches.delete(id);
      pending.cleanupAbort?.();
      if (fallbackToServer) void searchServerFallback(pending.query, pending.options).then(pending.resolve);
      else pending.resolve({ items: [], source: 'opfs' });
    }
    for (const [id, resolve] of pendingBarcodes.entries()) { pendingBarcodes.delete(id); resolve(null); }
    for (const [id, resolve] of pendingLegacyIds.entries()) { pendingLegacyIds.delete(id); resolve(new Map()); }
  };

  const handleWorkerMessage = (event: { data: WorkerResponseMessage }) => {
    if (disposed) return;
    const msg = event?.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'status') {
      if (msg.state.status === 'ready') clearInitWatchdog();
      else if (msg.state.status === 'fallback') { clearInitWatchdog(); cleanupWorker(); }
      else if (msg.state.status === 'syncing' && (msg.state.progressPct ?? 0) > 0) armWatchdog(30_000, 'Offline catalog sync stalled; using fast server catalog.');
      setState(msg.state);
      return;
    }
    if (msg.type === 'searchResult') {
      const p = pendingSearches.get(msg.requestId);
      if (!p) return;
      pendingSearches.delete(msg.requestId);
      p.cleanupAbort?.();
      p.resolve({ items: msg.requestId < latestSearchRequestId ? [] : (Array.isArray(msg.items) ? msg.items : []), source: 'opfs' });
      return;
    }
    if (msg.type === 'barcodeResult') {
      const r = pendingBarcodes.get(msg.requestId);
      if (r) { pendingBarcodes.delete(msg.requestId); r(msg.item ?? null); }
      return;
    }
    if (msg.type === 'legacyIdsResult') {
      const r = pendingLegacyIds.get(msg.requestId);
      if (r) { pendingLegacyIds.delete(msg.requestId); r(new Map(Array.isArray(msg.entries) ? msg.entries : [])); }
      return;
    }
    if (msg.type === 'error' && msg.requestId != null) {
      const ps = pendingSearches.get(msg.requestId);
      if (ps) { pendingSearches.delete(msg.requestId); ps.cleanupAbort?.(); void searchServerFallback(ps.query, ps.options).then(ps.resolve); return; }
      const rb = pendingBarcodes.get(msg.requestId);
      if (rb) { pendingBarcodes.delete(msg.requestId); rb(null); return; }
      const rl = pendingLegacyIds.get(msg.requestId);
      if (rl) { pendingLegacyIds.delete(msg.requestId); rl(new Map()); }
    }
  };

  const handleWorkerError = (event: { message?: string }) => {
    clearInitWatchdog();
    cleanupWorker();
    if (disposed) return;
    drainPending(true);
    const tier = lastManifest?.tier ?? state.tier;
    const foodCount = lastManifest?.foodCount ?? state.foodCount;
    const version = lastManifest?.version ?? state.version;
    setState({
      status: 'fallback',
      ...(tier !== undefined ? { tier } : {}),
      ...(foodCount !== undefined ? { foodCount } : {}),
      ...(version !== undefined ? { version } : {}),
      reason: event?.message || 'Catalog Web Worker encountered an unexpected error.',
    });
  };

  const startWorkerInit = async () => {
    const myGen = ++initGeneration;
    const isStale = () => disposed || myGen !== initGeneration;
    const storage = getStorage();

    let manifest: CatalogManifest | null = null;
    let cachedManifest: CatalogManifest | null = null;
    let cachedChecked = false;
    let fetchErr: string | null = null;

    try {
      const res = await getFetch()('/api/foods/manifest');
      if (isStale()) return;
      if (!res.ok) fetchErr = `Catalog manifest unavailable (HTTP ${res.status}).`;
      else {
        const parsed = (await res.json()) as unknown;
        if (isStale()) return;
        if (isValidCatalogManifest(parsed)) manifest = parsed;
        else fetchErr = 'Invalid catalog manifest response.';
      }
    } catch (err) {
      if (isStale()) return;
      fetchErr = err instanceof Error ? err.message : 'Failed to fetch catalog manifest.';
    }

    if (!manifest) {
      cachedManifest = await readCachedManifestFromOpfs(storage);
      cachedChecked = true;
      if (isStale()) return;
      if (cachedManifest) manifest = cachedManifest;
      else { setState({ status: 'fallback', reason: fetchErr ?? 'Catalog manifest unavailable.' }); return; }
    }

    lastManifest = manifest;
    if (!cachedChecked) {
      cachedManifest = await readCachedManifestFromOpfs(storage);
      if (isStale()) return;
    }

    if (!(cachedManifest && cachedManifest.sha256 === manifest.sha256)) {
      const quota = await checkOpfsQuota(manifest.rawBytes, storage);
      if (isStale()) return;
      if (!quota.ok) {
        setState({ status: 'fallback', tier: manifest.tier, foodCount: manifest.foodCount, version: manifest.version, reason: quota.reason });
        return;
      }
    }

    setState({ status: 'syncing', tier: manifest.tier, foodCount: manifest.foodCount, version: manifest.version, progressPct: 0 });
    try {
      cleanupWorker();
      const w = deps.createWorker ? deps.createWorker() : createDefaultBrowserWorker(manifest);
      if (isStale()) { w.terminate(); return; }
      worker = w;
      w.addEventListener('message', handleWorkerMessage as (ev: never) => void);
      w.addEventListener('error', handleWorkerError as (ev: never) => void);
      armWatchdog(15_000, 'Offline worker initialization timed out; using fast server catalog.');
      w.postMessage({ type: 'init', manifest } satisfies WorkerRequestMessage);
    } catch (err) {
      clearInitWatchdog();
      cleanupWorker();
      setState({
        status: 'fallback', tier: manifest.tier, foodCount: manifest.foodCount, version: manifest.version,
        reason: err instanceof Error ? err.message : 'Failed to start Catalog Web Worker.',
      });
    }
  };

  return {
    init() {
      if (initialized || disposed) return;
      initialized = true;
      const blocker = getEnvBlocker();
      if (blocker) { setState({ status: 'fallback', reason: blocker }); return; }
      void startWorkerInit();
    },
    async initIfCached() {
      if (disposed) return false;
      if (initialized) return true;
      if (getEnvBlocker()) return false;
      try {
        const root = (await getStorage()!.getDirectory!()) as { getFileHandle?: (n: string) => Promise<unknown> } | null;
        if (!root?.getFileHandle) return false;
        await root.getFileHandle('catalog-manifest.json');
      } catch { return false; }
      if (disposed) return false;
      this.init();
      return true;
    },
    retry() {
      if (disposed || state.status === 'ready' || state.status === 'syncing') return;
      const blocker = getEnvBlocker();
      if (blocker) { setState({ status: 'fallback', reason: blocker }); return; }
      initialized = true;
      clearInitWatchdog();
      cleanupWorker();
      void startWorkerInit();
    },
    getState: () => state,
    subscribe(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    async search(query, options) {
      if (options?.signal?.aborted) return { items: [], source: state.status === 'ready' ? 'opfs' : 'server' };
      if (state.status !== 'ready' || !worker) return searchServerFallback(query, options);
      if (!sanitizeFtsQuery(query)) return { items: [], source: 'opfs' };
      const requestId = nextRequestId++;
      latestSearchRequestId = requestId;
      for (const [oldId, old] of pendingSearches.entries()) {
        if (oldId < requestId) {
          pendingSearches.delete(oldId);
          old.cleanupAbort?.();
          worker.postMessage({ type: 'cancel', requestId: oldId } satisfies WorkerRequestMessage);
          old.resolve({ items: [], source: 'opfs' });
        }
      }
      return new Promise((resolve) => {
        let cleanupAbort: (() => void) | undefined;
        if (options?.signal) {
          const onAbort = () => {
            if (pendingSearches.delete(requestId)) {
              worker?.postMessage({ type: 'cancel', requestId } satisfies WorkerRequestMessage);
              resolve({ items: [], source: 'opfs' });
            }
          };
          options.signal.addEventListener('abort', onAbort, { once: true });
          cleanupAbort = () => options.signal!.removeEventListener('abort', onAbort);
        }
        pendingSearches.set(requestId, { resolve, query, options, cleanupAbort });
        worker!.postMessage({ type: 'search', requestId, query, limit: options?.limit, region: options?.region } satisfies WorkerRequestMessage);
      });
    },
    async lookupBarcode(barcode) {
      if (!barcode || typeof barcode !== 'string') return null;
      if (state.status !== 'ready' || !worker) return lookupBarcodeServerFallback(barcode);
      const requestId = nextRequestId++;
      return new Promise((resolve) => {
        pendingBarcodes.set(requestId, resolve);
        worker!.postMessage({ type: 'barcode', requestId, barcode } satisfies WorkerRequestMessage);
      });
    },
    async resolveLegacyIds(legacyIds) {
      if (!Array.isArray(legacyIds) || legacyIds.length === 0 || state.status !== 'ready' || !worker) return new Map();
      const uniqueIds = Array.from(new Set(legacyIds.map((id) => (typeof id === 'string' ? id.trim() : '')).filter(Boolean)));
      if (uniqueIds.length === 0) return new Map();
      const requestId = nextRequestId++;
      return new Promise((resolve) => {
        pendingLegacyIds.set(requestId, resolve);
        worker!.postMessage({ type: 'resolveLegacyIds', requestId, legacyIds: uniqueIds } satisfies WorkerRequestMessage);
      });
    },
    dispose() {
      disposed = true;
      initGeneration++;
      clearInitWatchdog();
      drainPending(false);
      cleanupWorker();
      listeners.clear();
    },
  };
}

let defaultController: ClientCatalogController = createClientCatalogController();
export const initClientCatalog = () => defaultController.init();
export const initClientCatalogIfCached = () => defaultController.initIfCached();
export const retryClientCatalog = () => defaultController.retry();
export const getCatalogSyncState = () => defaultController.getState();
export const subscribeCatalogSync = (cb: (state: CatalogSyncState) => void) => defaultController.subscribe(cb);
export const resetClientCatalogForTests = () => { defaultController.dispose(); defaultController = createClientCatalogController(); };
export const searchClientCatalog = (query: string, options?: { limit?: number; region?: string; signal?: AbortSignal }) => defaultController.search(query, options);
export const lookupClientCatalogBarcode = (barcode: string) => defaultController.lookupBarcode(barcode);
export const resolveClientLegacyIds = (legacyIds: string[]) => defaultController.resolveLegacyIds(legacyIds);
