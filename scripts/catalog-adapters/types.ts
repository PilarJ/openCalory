import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import type { MacroNutrients } from '@/types/nutrition';
import type { CatalogFoodInput } from '@/lib/foods/catalog-schema';

export interface AdapterLoadOptions {
  tier: 'core' | 'expanded';
  cacheDir: string;
  offlineOnly?: boolean;
  csvPath?: string;
  timeoutMs?: number;
  projectRoot?: string;
}

export interface CatalogAdapter {
  id: string;
  name: string;
  license: string;
  load(options: AdapterLoadOptions): Promise<CatalogFoodInput[]>;
}

export const DEFAULT_FETCH_TIMEOUT_MS = 25_000;
export const FIXED_CATALOG_TIMESTAMP = 1700000000000;
const CATALOG_COMPILER_USER_AGENT = 'openCalory-CatalogCompiler/1.0 (+https://github.com/NathanP278/openCalory)';

export const round2 = (val: number): number => Math.round((val + Number.EPSILON) * 100) / 100;

export function toFiniteNumber(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

export function detectDelimiter(headerLine: string): ',' | ';' | '\t' {
  let inQuotes = false, commas = 0, semicolons = 0, tabs = 0;
  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i];
    if (ch === '"') {
      if (inQuotes && headerLine[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') commas++;
      else if (ch === ';') semicolons++;
      else if (ch === '\t') tabs++;
    }
  }
  return tabs > commas && tabs >= semicolons ? '\t' : semicolons > commas ? ';' : ',';
}

export function parseRfc4180Delimited(text: string, delimiter?: ',' | ';' | '\t'): string[][] {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (!clean.trim()) return [];
  const firstNewline = clean.search(/\r?\n/);
  const sep = delimiter ?? detectDelimiter(firstNewline === -1 ? clean : clean.slice(0, firstNewline));

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }
  return rows;
}

function hasValidNonZeroMacros(m: MacroNutrients, maxCalories: number): boolean {
  const { calories, protein, carbs, fat, fiber } = m;
  return (
    Number.isFinite(calories) && Number.isFinite(protein) && Number.isFinite(carbs) && Number.isFinite(fat) && Number.isFinite(fiber) &&
    calories >= 0 && protein >= 0 && carbs >= 0 && fat >= 0 && fiber >= 0 &&
    !(calories === 0 && protein === 0 && carbs === 0 && fat === 0) &&
    calories <= maxCalories
  );
}

export function passesMacroQualityGate(macros: MacroNutrients, tier: 1 | 2 | 3 | 4): boolean {
  if (!hasValidNonZeroMacros(macros, 950)) return false;
  if (tier === 4 && macros.calories > 20) {
    const atwater = 4 * macros.protein + 4 * macros.carbs + 9 * macros.fat;
    if (Math.abs(macros.calories - atwater) > Math.max(50, 0.25 * macros.calories)) return false;
  }
  return true;
}

export function passesItemMacroQualityGate(
  item: Pick<CatalogFoodInput, 'basis' | 'servingWeightGrams' | 'nutrientsPerBasis' | 'accuracyTier'>
): boolean {
  const m = item.nutrientsPerBasis;
  if (item.basis === 'per100g' || item.basis === 'per100ml') return passesMacroQualityGate(m, item.accuracyTier);
  if (typeof item.servingWeightGrams === 'number' && Number.isFinite(item.servingWeightGrams) && item.servingWeightGrams > 0) {
    const s = 100 / item.servingWeightGrams;
    return passesMacroQualityGate(
      { calories: m.calories * s, protein: m.protein * s, carbs: m.carbs * s, fat: m.fat * s, fiber: m.fiber * s },
      item.accuracyTier
    );
  }
  return hasValidNonZeroMacros(m, 5000);
}

const TIER_BASE: Record<1 | 2 | 3 | 4, number> = { 1: 100, 2: 75, 3: 50, 4: 25 };

export function computeSearchRank(
  item: Pick<CatalogFoodInput, 'accuracyTier' | 'name' | 'brand' | 'servingOptions' | 'micronutrientsPerBasis' | 'region'>
): number {
  let score = TIER_BASE[item.accuracyTier] ?? 25;
  if (!item.brand?.trim()) score += 8;
  score -= Math.min(18, Math.floor((item.name || '').trim().length / 6));

  const householdCount = (item.servingOptions ?? []).filter((o) => {
    const u = (o.unit || '').toLowerCase();
    return u !== 'g' && u !== 'ml' && u !== 'oz' && u !== 'fl oz';
  }).length;
  score += Math.min(10, householdCount * 3);

  const microCount = item.micronutrientsPerBasis
    ? Object.values(item.micronutrientsPerBasis).filter((v) => typeof v === 'number' && Number.isFinite(v)).length
    : 0;
  score += Math.min(8, Math.floor(microCount / 2));
  return round2(score);
}

async function fetchToCacheFile(
  url: string,
  destPath: string,
  stream: boolean,
  options?: { offlineOnly?: boolean; timeoutMs?: number }
): Promise<string | null> {
  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) return destPath;
  if (options?.offlineOnly) return null;

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.tmp`;
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
      headers: { 'User-Agent': CATALOG_COMPILER_USER_AGENT },
    });
    if (!response.ok || (stream && !response.body)) {
      console.warn(`[catalog] ${stream ? 'Stream download' : 'Download'} failed (${response.status}) for ${url}`);
      return null;
    }
    if (stream) {
      await pipeline(Readable.fromWeb(response.body as unknown as NodeWebReadableStream), fs.createWriteStream(tmpPath));
    } else {
      fs.writeFileSync(tmpPath, Buffer.from(await response.arrayBuffer()));
    }
    fs.renameSync(tmpPath, destPath);
    return destPath;
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    console.warn(`[catalog] Could not ${stream ? 'stream-download' : 'download'} ${url}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export const downloadToCache = (url: string, destPath: string, options?: { offlineOnly?: boolean; timeoutMs?: number }) =>
  fetchToCacheFile(url, destPath, false, options);

export const downloadStreamToCache = (url: string, destPath: string, options?: { offlineOnly?: boolean; timeoutMs?: number }) =>
  fetchToCacheFile(url, destPath, true, options);

export function extractZipFile(zipPath: string, outputDir: string): boolean {
  fs.mkdirSync(outputDir, { recursive: true });
  try {
    execFileSync('tar', ['-xf', zipPath, '-C', outputDir], { stdio: 'pipe' });
    return true;
  } catch {
    try {
      execFileSync('unzip', ['-q', '-o', zipPath, '-d', outputDir], { stdio: 'pipe' });
      return true;
    } catch (err) {
      console.warn(`[catalog] Failed to extract ${zipPath}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
