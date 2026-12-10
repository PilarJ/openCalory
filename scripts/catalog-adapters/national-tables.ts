import fs from 'node:fs';
import path from 'node:path';
import type { MacroNutrients, Micronutrients } from '@/types/nutrition';
import type { CatalogFoodInput } from '@/lib/foods/catalog-schema';
import { cleanFoodDisplayName, generateFoodAliases } from '@/lib/foods/name-normalizer';
import { enrichServingOptions } from '@/lib/foods/portion-enrichment';
import {
  type AdapterLoadOptions,
  type CatalogAdapter,
  FIXED_CATALOG_TIMESTAMP as FIXED_TIMESTAMP,
  computeSearchRank,
  downloadStreamToCache,
  extractZipFile,
  parseRfc4180Delimited,
  passesMacroQualityGate,
  round2,
} from './types';

export { parseRfc4180Delimited };

export type NationalTableId =
  | 'cnf' | 'cofid' | 'ausnut' | 'mext' | 'bls' | 'ciqual'
  | 'nevo' | 'frida' | 'livsmedelsverket' | 'taco' | 'indb';

export interface NationalTableDefinition {
  id: NationalTableId;
  name: string;
  region: string;
  license: string;
  fileCandidates: string[];
  downloadUrl?: string;
}

export const NATIONAL_TABLE_SOURCES: NationalTableDefinition[] = [
  { id: 'cnf', name: 'Canadian Nutrient File (Health Canada)', region: 'CA', license: 'Open Government Licence – Canada', fileCandidates: ['cnf.json', 'cnf.csv'], downloadUrl: 'https://www.canada.ca/content/dam/hc-sc/migration/hc-sc/fn-an/alt_formats/zip/nutrition/fiche-nutri-data/cnf-fcen-csv.zip' },
  { id: 'cofid', name: 'UK McCance & Widdowson CoFID', region: 'GB', license: 'Open Government Licence v3.0', fileCandidates: ['cofid.json', 'cofid.csv'] },
  { id: 'ausnut', name: 'FSANZ AUSNUT / Australian Food Composition Database', region: 'AU', license: 'CC BY 4.0', fileCandidates: ['ausnut.json', 'ausnut.csv'] },
  { id: 'mext', name: 'Japan MEXT Standard Tables of Food Composition', region: 'JP', license: 'CC BY 4.0 / Japanese Government Open Data', fileCandidates: ['mext.json', 'mext.csv'] },
  { id: 'bls', name: 'Germany Bundeslebensmittelschlüssel (BLS 4.0)', region: 'DE', license: 'CC BY 4.0', fileCandidates: ['bls.json', 'bls.csv'] },
  { id: 'ciqual', name: 'France ANSES-Ciqual Food Composition Table', region: 'FR', license: 'Licence Ouverte / Open Licence v2.0', fileCandidates: ['ciqual.json', 'ciqual.csv'], downloadUrl: 'https://www.data.gouv.fr/fr/datasets/r/05a47412-0617-41b6-a958-1678f60a5f07' },
  { id: 'nevo', name: 'Netherlands RIVM NEVO Table', region: 'NL', license: 'CC0 / Public Domain', fileCandidates: ['nevo.json', 'nevo.csv'] },
  { id: 'frida', name: 'Denmark DTU Food Frida Database', region: 'DK', license: 'CC BY 4.0', fileCandidates: ['frida.json', 'frida.csv'] },
  { id: 'livsmedelsverket', name: 'Sweden Livsmedelsverket Food Database', region: 'SE', license: 'CC BY 4.0 / Public Data', fileCandidates: ['livsmedelsverket.json', 'livsmedelsverket.csv'] },
  { id: 'taco', name: 'Brazil TBCA / TACO (NEPA-UNICAMP)', region: 'BR', license: 'Open Academic / CC BY', fileCandidates: ['taco.json', 'tbca.json', 'taco.csv'] },
  { id: 'indb', name: 'India Anuvaad INDB / NIN IFCT', region: 'IN', license: 'CC BY 4.0', fileCandidates: ['indb.json', 'ifct.json', 'indb.csv'] },
];

const TABLE_MAP = new Map<NationalTableId, NationalTableDefinition>(NATIONAL_TABLE_SOURCES.map((d) => [d.id, d]));

const MICRO_FIELD_MAP: Array<[keyof Micronutrients, string[]]> = [
  ['sodiumMg', ['sodiumMg', 'sodium_mg', 'sodium']],
  ['potassiumMg', ['potassiumMg', 'potassium_mg', 'potassium']],
  ['calciumMg', ['calciumMg', 'calcium_mg', 'calcium']],
  ['ironMg', ['ironMg', 'iron_mg', 'iron']],
  ['sugarG', ['sugarG', 'sugar_g', 'sugars', 'sugar']],
  ['saturatedFatG', ['saturatedFatG', 'saturated_fat_g', 'saturated_fat', 'saturatedFat']],
  ['cholesterolMg', ['cholesterolMg', 'cholesterol_mg', 'cholesterol']],
];

function toNum(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(',', '.');
    if (!cleaned || cleaned === 'Tr' || cleaned === '-' || cleaned === 'N') return 0;
    const n = Number(cleaned);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function pickField(row: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null && row[key] !== '') return row[key];
  }
  return undefined;
}

export function parseNationalTableRows(tableId: NationalTableId, rows: Record<string, unknown>[]): CatalogFoodInput[] {
  const def = TABLE_MAP.get(tableId);
  if (!def) return [];

  const results: CatalogFoodInput[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== 'object') continue;

    const rawNameVal = pickField(row, ['name', 'food_name', 'FoodName', 'alim_nom_eng', 'alim_nom_fr', 'description', 'Description']);
    const rawName = typeof rawNameVal === 'string' ? rawNameVal.trim() : '';
    if (!rawName) continue;

    const rawIdVal = pickField(row, ['id', 'food_code', 'FoodCode', 'alim_code', 'code']);
    const rawId = rawIdVal != null ? String(rawIdVal).trim() : `${i + 1}`;
    const nutrientsPerBasis: MacroNutrients = {
      calories: round2(toNum(pickField(row, ['calories', 'energy_kcal', 'kcal', 'Energy (kcal)', 'enerc_kcal']))),
      protein: round2(toNum(pickField(row, ['protein', 'Protein', 'protein_g', 'protcnt']))),
      carbs: round2(toNum(pickField(row, ['carbs', 'carbohydrates', 'Carbohydrate', 'carb_g', 'chocdf']))),
      fat: round2(toNum(pickField(row, ['fat', 'total_fat', 'Fat', 'fat_g', 'fatce']))),
      fiber: round2(toNum(pickField(row, ['fiber', 'fibre', 'dietary_fiber', 'fibtg']))),
    };
    if (!passesMacroQualityGate(nutrientsPerBasis, 1)) continue;

    const micros: Micronutrients = {};
    for (const [microKey, candidates] of MICRO_FIELD_MAP) {
      const val = toNum(pickField(row, candidates));
      if (val > 0) micros[microKey] = round2(val);
    }

    const categoryVal = pickField(row, ['category', 'food_group', 'group', 'alim_grp_nom_eng']);
    const category = typeof categoryVal === 'string' && categoryVal.trim() ? categoryVal.trim() : undefined;
    const cleanName = cleanFoodDisplayName(rawName);
    if (!cleanName) continue;

    const existingAliases = Array.isArray(row.aliases) ? row.aliases.filter((a): a is string => typeof a === 'string') : undefined;
    const aliases = generateFoodAliases(rawName, cleanName, existingAliases);

    const record: CatalogFoodInput = {
      id: `${tableId}:${rawId}`,
      barcode: null,
      source: 'catalog',
      sourceProvider: tableId,
      accuracyTier: 1,
      region: def.region,
      ...(category ? { category } : {}),
      name: cleanName,
      ...(aliases.length > 0 ? { aliases } : {}),
      basis: 'per100g',
      servingSize: 100,
      servingUnit: 'g',
      servingOptions: enrichServingOptions({ name: cleanName, category, basis: 'per100g' }),
      nutrientsPerBasis,
      micronutrientsPerBasis: micros,
      updatedAt: FIXED_TIMESTAMP,
    };
    record.searchRank = computeSearchRank(record);
    results.push(record);
  }
  return results;
}

export function parseNationalTableCsv(csvText: string, delimiter?: ',' | ';' | '\t'): Record<string, unknown>[] {
  const parsedRows = parseRfc4180Delimited(csvText, delimiter);
  if (parsedRows.length < 2) return [];
  const headers = parsedRows[0].map((h) => h.trim());
  const rows: Record<string, unknown>[] = [];
  for (let i = 1; i < parsedRows.length; i++) {
    const vals = parsedRows[i];
    const obj: Record<string, unknown> = {};
    for (let j = 0; j < headers.length; j++) if (headers[j]) obj[headers[j]] = (vals[j] ?? '').trim();
    rows.push(obj);
  }
  return rows;
}

type NormalizedNutrientField = 'calories' | 'protein' | 'carbs' | 'fat' | 'fiber' | 'sodium' | 'sugar' | 'saturatedFat' | 'calcium' | 'iron' | 'potassium';

const CNF_NUTRIENT_CODE_MAP: Record<string, NormalizedNutrientField> = {
  '208': 'calories', '203': 'protein', '205': 'carbs', '204': 'fat', '291': 'fiber',
  '307': 'sodium', '269': 'sugar', '606': 'saturatedFat', '301': 'calcium', '303': 'iron', '306': 'potassium',
};
const CNF_NUTRIENT_SYMBOL_MAP: Record<string, NormalizedNutrientField> = {
  KCAL: 'calories', PROT: 'protein', CARB: 'carbs', FAT: 'fat', TDF: 'fiber',
  NA: 'sodium', TSUG: 'sugar', FASAT: 'saturatedFat', CA: 'calcium', FE: 'iron', K: 'potassium',
};

function findFileCaseInsensitive(dir: string, targetFilename: string): string | null {
  if (!fs.existsSync(dir)) return null;
  const targetLower = targetFilename.toLowerCase();
  const scanDir = (d: string): fs.Dirent[] => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  const entries = scanDir(dir);
  for (const e of entries) if (e.isFile() && e.name.toLowerCase() === targetLower) return path.join(dir, e.name);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const subDir = path.join(dir, e.name);
    for (const sub of scanDir(subDir)) if (sub.isFile() && sub.name.toLowerCase() === targetLower) return path.join(subDir, sub.name);
  }
  return null;
}

function getFieldCI(row: Record<string, unknown>, candidates: string[]): string {
  for (const c of candidates) if (row[c] !== undefined && row[c] !== null) return String(row[c]).trim();
  const lowerSet = new Set(candidates.map((c) => c.toLowerCase()));
  for (const [k, v] of Object.entries(row)) if (v !== undefined && v !== null && lowerSet.has(k.toLowerCase())) return String(v).trim();
  return '';
}

export function parseCnfCsvDir(dir: string): Record<string, unknown>[] {
  const foodNamePath = findFileCaseInsensitive(dir, 'FOOD NAME.csv');
  const nutrientNamePath = findFileCaseInsensitive(dir, 'NUTRIENT NAME.csv');
  const nutrientAmountPath = findFileCaseInsensitive(dir, 'NUTRIENT AMOUNT.csv');
  if (!foodNamePath || !nutrientNamePath || !nutrientAmountPath) return [];

  const groupMap = new Map<string, string>();
  const foodGroupPath = findFileCaseInsensitive(dir, 'FOOD GROUP.csv');
  if (foodGroupPath) {
    for (const row of parseNationalTableCsv(fs.readFileSync(foodGroupPath, 'utf8'))) {
      const gid = getFieldCI(row, ['FoodGroupID', 'FoodGroupCode']);
      const gname = getFieldCI(row, ['FoodGroupName', 'FoodGroupNameF']);
      if (gid && gname) groupMap.set(gid, gname);
    }
  }

  const nutrientIdToField = new Map<string, NormalizedNutrientField>();
  const nutrientNameRows = parseNationalTableCsv(fs.readFileSync(nutrientNamePath, 'utf8'));
  for (const row of nutrientNameRows) {
    const nid = getFieldCI(row, ['NutrientID']);
    if (!nid) continue;
    const code = getFieldCI(row, ['NutrientCode']);
    const sym = getFieldCI(row, ['NutrientSymbol']).toUpperCase();
    const mapped = CNF_NUTRIENT_CODE_MAP[code] ?? CNF_NUTRIENT_SYMBOL_MAP[sym] ?? (!code && !sym ? CNF_NUTRIENT_CODE_MAP[nid] : undefined);
    if (mapped) nutrientIdToField.set(nid, mapped);
  }

  const nutrientsByFood = new Map<string, Partial<Record<NormalizedNutrientField, number>>>();
  for (const row of parseNationalTableCsv(fs.readFileSync(nutrientAmountPath, 'utf8'))) {
    const fid = getFieldCI(row, ['FoodID']), nid = getFieldCI(row, ['NutrientID']);
    if (!fid || !nid) continue;
    const field = nutrientIdToField.get(nid) ?? (nutrientNameRows.length === 0 ? CNF_NUTRIENT_CODE_MAP[nid] : undefined);
    if (!field) continue;
    let entry = nutrientsByFood.get(fid);
    if (!entry) { entry = {}; nutrientsByFood.set(fid, entry); }
    entry[field] = toNum(getFieldCI(row, ['NutrientValue']));
  }

  const normalizedRows: Record<string, unknown>[] = [];
  for (const row of parseNationalTableCsv(fs.readFileSync(foodNamePath, 'utf8'))) {
    const fid = getFieldCI(row, ['FoodID', 'FoodCode']);
    const description = getFieldCI(row, ['FoodDescription', 'FoodDescriptionF']);
    if (!fid || !description) continue;
    const gid = getFieldCI(row, ['FoodGroupID']);
    const category = (gid ? groupMap.get(gid) : undefined) ?? (getFieldCI(row, ['FoodGroupName', 'Category']) || undefined);
    const n = nutrientsByFood.get(fid) ?? {};
    normalizedRows.push({
      id: fid, name: description, ...(category ? { category } : {}),
      calories: n.calories ?? 0, protein: n.protein ?? 0, carbs: n.carbs ?? 0, fat: n.fat ?? 0, fiber: n.fiber ?? 0,
      sodium: n.sodium ?? 0, sugar: n.sugar ?? 0, saturatedFat: n.saturatedFat ?? 0, calcium: n.calcium ?? 0, iron: n.iron ?? 0, potassium: n.potassium ?? 0,
    });
  }
  return normalizedRows;
}

const normalizeHeader = (header: string) => header.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function parseCiqualNumber(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val !== 'string') return 0;
  const t = val.trim();
  const lower = t.toLowerCase();
  if (!t || t.startsWith('<') || lower === '-' || lower === 'traces' || lower === 'tr' || lower === 'n' || lower === 'na') return 0;
  const n = Number(t.replace(/\s+/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

function findHeader(headers: Array<{ raw: string; norm: string }>, preds: Array<(norm: string) => boolean>): string | null {
  for (const pred of preds) {
    const m = headers.find((h) => pred(h.norm));
    if (m) return m.raw;
  }
  return null;
}

export function parseCiqualCsvText(text: string): Record<string, unknown>[] {
  const trimmedStart = text?.trimStart() ?? '';
  if (!trimmedStart || trimmedStart.startsWith('<') || trimmedStart.slice(0, 200).toLowerCase().includes('<html')) return [];
  const rawRows = parseNationalTableCsv(text);
  if (rawRows.length === 0) return [];

  const meta = Object.keys(rawRows[0]).map((raw) => ({ raw, norm: normalizeHeader(raw) }));
  const nameCol = findHeader(meta, [(h) => h === 'alim_nom_eng', (h) => h === 'alim_nom_fr', (h) => h === 'name' || h === 'food_name']);
  if (!nameCol) return [];

  const idCol = findHeader(meta, [(h) => h === 'alim_code', (h) => h === 'id' || h === 'code']);
  const categoryCol = findHeader(meta, [(h) => h === 'alim_grp_nom_eng', (h) => h === 'alim_grp_nom_fr', (h) => h === 'alim_ssgrp_nom_eng', (h) => h === 'alim_ssgrp_nom_fr', (h) => h === 'category' || h === 'food_group']);
  const cols: Record<NormalizedNutrientField, string | null> = {
    calories: findHeader(meta, [(h) => h.includes('kcal') && (h.includes('1169') || h.includes('reglement') || h.includes('regulation')), (h) => h.includes('kcal'), (h) => h === 'calories']),
    protein: findHeader(meta, [(h) => (h.startsWith('protein') || h.startsWith('proteine')) && h.includes('6.25'), (h) => h.startsWith('protein') || h.startsWith('proteine')]),
    carbs: findHeader(meta, [(h) => h.startsWith('carbohydrate') || h.startsWith('glucide') || h === 'carbs']),
    fat: findHeader(meta, [(h) => (h.startsWith('fat') && !h.startsWith('fatty')) || h.startsWith('lipide') || h === 'total fat']),
    fiber: findHeader(meta, [(h) => h.startsWith('fibre') || h.startsWith('fiber') || h.startsWith('dietary fib')]),
    sodium: findHeader(meta, [(h) => h.startsWith('sodium')]),
    sugar: findHeader(meta, [(h) => h.startsWith('sugar') || h.startsWith('sucre')]),
    saturatedFat: findHeader(meta, [(h) => h.includes('saturated') || h.includes('satures') || h.startsWith('ag sat') || h.startsWith('fa sat')]),
    calcium: findHeader(meta, [(h) => h.startsWith('calcium')]),
    iron: findHeader(meta, [(h) => h.startsWith('iron') || h === 'fer' || h.startsWith('fer ') || h.startsWith('fer(')]),
    potassium: findHeader(meta, [(h) => h.startsWith('potassium')]),
  };

  const normalizedRows: Record<string, unknown>[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const row = rawRows[i];
    const name = String(row[nameCol] ?? '').trim();
    if (!name) continue;
    const category = categoryCol ? String(row[categoryCol] ?? '').trim() || undefined : undefined;
    const out: Record<string, unknown> = {
      id: idCol ? String(row[idCol] ?? '').trim() || `${i + 1}` : `${i + 1}`,
      name,
      ...(category ? { category } : {}),
    };
    for (const [k, col] of Object.entries(cols)) out[k] = col ? parseCiqualNumber(row[col]) : 0;
    normalizedRows.push(out);
  }
  return normalizedRows;
}

const unlinkQuiet = (p: string) => { try { fs.unlinkSync(p); } catch { /* ignore */ } };
const writeJsonAtomic = (destPath: string, data: unknown) => {
  const tmpPath = `${destPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, destPath);
};

async function tryAutoDownloadNationalTable(def: NationalTableDefinition, nationalDir: string, options: AdapterLoadOptions): Promise<string | null> {
  if (!def.downloadUrl || options.offlineOnly) return null;
  const destJson = path.join(nationalDir, `${def.id}.json`);
  const timeoutMs = options.timeoutMs ?? 60_000;

  try {
    if (def.id === 'cnf') {
      const downloaded = await downloadStreamToCache(def.downloadUrl, path.join(nationalDir, 'cnf-fcen-csv.zip'), { offlineOnly: options.offlineOnly, timeoutMs });
      if (!downloaded) return null;
      const header = Buffer.alloc(2);
      const fd = fs.openSync(downloaded, 'r');
      const bytesRead = (() => { try { return fs.readSync(fd, header, 0, 2, 0); } finally { fs.closeSync(fd); } })();
      if (bytesRead < 2 || header[0] !== 0x50 || header[1] !== 0x4b) {
        unlinkQuiet(downloaded);
        console.warn(`[national-tables] Auto-downloaded ${def.id} payload is not a valid ZIP archive — skipping cache write.`);
        return null;
      }
      const extractDir = path.join(nationalDir, 'cnf-extracted');
      if (!extractZipFile(downloaded, extractDir)) { unlinkQuiet(downloaded); return null; }
      const rows = parseCnfCsvDir(extractDir);
      if (rows.length === 0) { console.warn(`[national-tables] Auto-downloaded ${def.id} archive yielded 0 structured rows — skipping.`); return null; }
      writeJsonAtomic(destJson, rows);
      return destJson;
    }

    if (def.id === 'ciqual') {
      const downloaded = await downloadStreamToCache(def.downloadUrl, path.join(nationalDir, 'ciqual-raw.csv'), { offlineOnly: options.offlineOnly, timeoutMs });
      if (!downloaded) return null;
      const rows = parseCiqualCsvText(fs.readFileSync(downloaded, 'utf8'));
      if (rows.length === 0) { unlinkQuiet(downloaded); console.warn(`[national-tables] Auto-downloaded ${def.id} yielded 0 rows — skipping.`); return null; }
      writeJsonAtomic(destJson, rows);
      return destJson;
    }
  } catch (err) {
    console.warn(`[national-tables] Auto-download failed for ${def.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return null;
}

export const nationalTablesAdapter: CatalogAdapter = {
  id: 'national-tables',
  name: 'National Food Composition Tables (CNF, CoFID, AUSNUT, MEXT, BLS, Ciqual, NEVO, Frida, Livsmedelsverket, TACO, INDB)',
  license: 'Public Domain / CC BY 4.0 / Open Government',
  async load(options: AdapterLoadOptions): Promise<CatalogFoodInput[]> {
    const nationalDir = path.join(options.cacheDir, 'national');
    const results: CatalogFoodInput[] = [];
    if (!fs.existsSync(nationalDir)) {
      if (options.offlineOnly) {
        console.log(`[national-tables] No cached national table files in ${nationalDir} — skipping.`);
        return results;
      }
      fs.mkdirSync(nationalDir, { recursive: true });
    }

    for (const def of NATIONAL_TABLE_SOURCES) {
      let foundFile = def.fileCandidates
        .map((c) => path.join(nationalDir, c))
        .find((full) => fs.existsSync(full) && fs.statSync(full).size > 0) ?? null;

      if (!foundFile && def.downloadUrl && !options.offlineOnly) {
        foundFile = await tryAutoDownloadNationalTable(def, nationalDir, options);
      }
      if (!foundFile) { console.log(`[national-tables] ${def.id} (${def.region}) not cached — skipping.`); continue; }

      try {
        const rawText = fs.readFileSync(foundFile, 'utf8');
        let rows: Record<string, unknown>[] = [];
        if (foundFile.endsWith('.json')) {
          const parsed = JSON.parse(rawText);
          rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.foods) ? parsed.foods : [];
        } else if (def.id === 'ciqual') {
          rows = parseCiqualCsvText(rawText);
          if (rows.length === 0) rows = parseNationalTableCsv(rawText);
        } else {
          rows = parseNationalTableCsv(rawText);
        }
        const items = parseNationalTableRows(def.id, rows);
        console.log(`[national-tables] Loaded ${items.length} foods from ${def.id} (${def.region})`);
        results.push(...items);
      } catch (err) {
        console.warn(`[national-tables] Failed parsing ${foundFile}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return results;
  },
};
