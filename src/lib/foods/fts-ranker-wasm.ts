import type { CatalogFoodRow } from '@/lib/foods/catalog-schema';
import type { CandidateRow } from '@/lib/foods/fts-query';

interface FtsRankerExports {
  memory: WebAssembly.Memory;
  alloc_input: (minCap: number) => number;
  output_ptr: () => number;
  rank_candidates_bin: (inLen: number) => number;
}

const U32_MAX = 0xffffffff;
const textEncoder = new TextEncoder();

let wasmExports: FtsRankerExports | null = null;
let initPromise: Promise<boolean> | null = null;
let wasmDisabled = false;
let cachedMemBuf: ArrayBuffer | null = null;
let cachedU8: Uint8Array | null = null;
let cachedDv: DataView | null = null;

function extractExports(instance: WebAssembly.Instance): FtsRankerExports | null {
  const exp = instance.exports as Partial<FtsRankerExports>;
  if (
    exp.memory instanceof WebAssembly.Memory &&
    typeof exp.alloc_input === 'function' &&
    typeof exp.output_ptr === 'function' &&
    typeof exp.rank_candidates_bin === 'function'
  ) {
    return exp as FtsRankerExports;
  }
  return null;
}

export function isFtsRankerWasmReady(): boolean {
  return !wasmDisabled && wasmExports !== null;
}

export function setFtsRankerWasmDisabled(disabled: boolean): void {
  wasmDisabled = disabled;
}

export function resetFtsRankerWasmForTests(): void {
  wasmExports = null;
  initPromise = null;
  wasmDisabled = false;
  cachedMemBuf = null;
  cachedU8 = null;
  cachedDv = null;
}

export async function initFtsRankerWasmFromBytes(bytes: BufferSource): Promise<boolean> {
  if (wasmExports) return true;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const result = await WebAssembly.instantiate(bytes, {});
      const instance = 'instance' in result ? result.instance : result;
      const exports = extractExports(instance);
      if (!exports) return false;
      wasmExports = exports;
      return true;
    } catch {
      return false;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

export async function initFtsRankerWasmFromUrl(
  url = '/wasm/fts-ranker.wasm'
): Promise<boolean> {
  if (wasmExports) return true;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const response = await fetch(url);
      if (!response.ok) return false;

      let instance: WebAssembly.Instance | null = null;
      if (typeof WebAssembly.instantiateStreaming === 'function') {
        try {
          const streamed = await WebAssembly.instantiateStreaming(response.clone(), {});
          instance = streamed.instance;
        } catch {
          // Fall back to arrayBuffer() when MIME type is not application/wasm
        }
      }
      if (!instance) {
        const buffer = await response.arrayBuffer();
        const instantiated = await WebAssembly.instantiate(buffer, {});
        instance = instantiated.instance;
      }

      const exports = extractExports(instance);
      if (!exports) return false;
      wasmExports = exports;
      return true;
    } catch {
      return false;
    } finally {
      initPromise = null;
    }
  })();

  return initPromise;
}

/**
 * Encodes string into `u8` starting at `pos + 4`, writes its UTF-8 byte length at `pos`,
 * and returns the new cursor offset.
 */
function writeString(
  u8: Uint8Array,
  dv: DataView,
  pos: number,
  str: string
): number {
  const len = str.length;
  if (len === 0) {
    dv.setUint32(pos, 0, true);
    return pos + 4;
  }

  // Fast path: inline ASCII copy avoids TextEncoder.encodeInto subarray overhead
  // on typical food names, brands, and regions.
  let ascii = true;
  const start = pos + 4;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x80) {
      ascii = false;
      break;
    }
    u8[start + i] = code;
  }
  if (ascii) {
    dv.setUint32(pos, len, true);
    return start + len;
  }

  const encoded = textEncoder.encodeInto(str, u8.subarray(start));
  dv.setUint32(pos, encoded.written, true);
  return start + encoded.written;
}

/**
 * Synchronous Rust-WASM candidate scorer & ranker.
 * Returns null if WASM is not initialized or disabled (caller falls back to JS).
 */
export function rankCandidatesWasm(
  candidates: readonly CandidateRow[],
  queryTokens: readonly string[],
  limit: number,
  region?: string
): CatalogFoodRow[] | null {
  if (wasmDisabled || !wasmExports) return null;
  const candCount = candidates.length;
  if (candCount === 0 || limit <= 0) return [];

  const hasRegion = typeof region === 'string' && region.length > 0;
  const regionStr = hasRegion ? region : '';

  // Compute guaranteed upper bound on UTF-8 encoded payload size in one linear pass.
  let maxBytes = 16 + (hasRegion ? 4 + regionStr.length * 3 : 0);
  const qtCount = queryTokens.length;
  for (let i = 0; i < qtCount; i++) {
    maxBytes += 4 + queryTokens[i].length * 3;
  }
  for (let i = 0; i < candCount; i++) {
    const row = candidates[i].row;
    maxBytes +=
      40 +
      (row.name.length + row.brand.length + row.aliases.length + row.region.length) * 3;
  }

  const inPtr = wasmExports.alloc_input(maxBytes);
  const memBuf = wasmExports.memory.buffer;
  if (memBuf !== cachedMemBuf) {
    cachedMemBuf = memBuf;
    cachedU8 = new Uint8Array(memBuf);
    cachedDv = new DataView(memBuf);
  }
  const u8 = cachedU8!;
  const dv = cachedDv!;

  let pos = inPtr;
  dv.setUint32(pos, limit >>> 0, true);
  pos += 4;
  dv.setUint32(pos, hasRegion ? 1 : 0, true);
  pos += 4;
  if (hasRegion) {
    pos = writeString(u8, dv, pos, regionStr);
  }

  dv.setUint32(pos, qtCount >>> 0, true);
  pos += 4;
  for (let i = 0; i < qtCount; i++) {
    pos = writeString(u8, dv, pos, queryTokens[i]);
  }

  dv.setUint32(pos, candCount >>> 0, true);
  pos += 4;
  for (let i = 0; i < candCount; i++) {
    const cand = candidates[i];
    const row = cand.row;
    dv.setFloat64(pos, cand.bm25, true);
    pos += 8;
    dv.setFloat64(pos, row.accuracy_tier, true);
    pos += 8;
    dv.setFloat64(pos, row.search_rank, true);
    pos += 8;
    pos = writeString(u8, dv, pos, row.name);
    pos = writeString(u8, dv, pos, row.brand);
    pos = writeString(u8, dv, pos, row.aliases);
    pos = writeString(u8, dv, pos, row.region);
  }

  const writtenLen = pos - inPtr;
  const outCount = wasmExports.rank_candidates_bin(writtenLen) >>> 0;
  if (outCount === U32_MAX) {
    return null;
  }
  if (outCount === 0) {
    return [];
  }

  const outPtr = wasmExports.output_ptr() >>> 0;
  const indices = new Uint32Array(wasmExports.memory.buffer, outPtr, outCount);
  const ranked = new Array<CatalogFoodRow>(outCount);
  for (let i = 0; i < outCount; i++) {
    ranked[i] = candidates[indices[i]].row;
  }
  return ranked;
}
