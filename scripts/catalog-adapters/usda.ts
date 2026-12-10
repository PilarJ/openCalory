import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { FoodServingOption, Micronutrients, MacroNutrients } from '@/types/nutrition';
import type { UsdaFoodPayload, UsdaNutrientEntry } from '@/lib/foods/usda-adapter';
import type { CatalogFoodInput } from '@/lib/foods/catalog-schema';
import { cleanFoodDisplayName, generateFoodAliases } from '@/lib/foods/name-normalizer';
import { extractUsdaPortions, enrichServingOptions } from '@/lib/foods/portion-enrichment';
import { normalizeBarcode } from '@/lib/foods/dedup';
import { parseHouseholdServingText } from '@/lib/nutrition/scaling';
import {
  type AdapterLoadOptions,
  type CatalogAdapter,
  FIXED_CATALOG_TIMESTAMP as FIXED_TIMESTAMP,
  computeSearchRank,
  downloadStreamToCache,
  downloadToCache,
  extractZipFile,
  passesMacroQualityGate,
  round2,
} from './types';

export type UsdaDatasetKind = 'foundation' | 'sr_legacy' | 'fndds' | 'branded';
export const USDA_BRANDED_MAX_ITEMS = 25_000;

const USDA_JSON_DATASETS: Array<{
  url: string; zipName: string; jsonPattern: RegExp; rootKey: string; dataset: UsdaDatasetKind;
}> = [
  { url: 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_foundation_food_json_2024-10-31.zip', zipName: 'foundation.zip', jsonPattern: /foundation.*\.json$/i, rootKey: 'FoundationFoods', dataset: 'foundation' },
  { url: 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_sr_legacy_food_json_2018-04.zip', zipName: 'sr_legacy.zip', jsonPattern: /sr_legacy.*\.json$/i, rootKey: 'SRLegacyFoods', dataset: 'sr_legacy' },
  { url: 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_survey_food_json_2024-10-31.zip', zipName: 'fndds.zip', jsonPattern: /survey.*\.json$/i, rootKey: 'SurveyFoods', dataset: 'fndds' },
];
const BRANDED_CSV_ZIP_URL = 'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_branded_food_csv_2024-10-31.zip';

const MICRO_BY_ID: Record<number, keyof Micronutrients> = {
  1093: 'sodiumMg', 1092: 'potassiumMg', 1087: 'calciumMg', 1089: 'ironMg', 1090: 'magnesiumMg', 1095: 'zincMg',
  1106: 'vitaminAMcg', 1162: 'vitaminCMg', 1114: 'vitaminDMcg', 1175: 'vitaminB6Mg', 1178: 'vitaminB12Mcg',
  1177: 'folateMcg', 1235: 'addedSugarG', 1258: 'saturatedFatG', 1253: 'cholesterolMg', 1057: 'caffeineMg', 1018: 'alcoholG',
};
const MICRO_BY_NUM: Record<string, keyof Micronutrients> = {
  '307': 'sodiumMg', '306': 'potassiumMg', '301': 'calciumMg', '303': 'ironMg', '304': 'magnesiumMg', '309': 'zincMg',
  '320': 'vitaminAMcg', '401': 'vitaminCMg', '328': 'vitaminDMcg', '415': 'vitaminB6Mg', '418': 'vitaminB12Mcg',
  '417': 'folateMcg', '539': 'addedSugarG', '606': 'saturatedFatG', '601': 'cholesterolMg', '262': 'caffeineMg', '221': 'alcoholG',
};

const ACCURACY_TIER: Record<UsdaDatasetKind, 1 | 2 | 3> = { foundation: 1, sr_legacy: 1, fndds: 2, branded: 3 };

function extractNutrient(entry: UsdaNutrientEntry) {
  const number = (typeof entry.nutrient?.number === 'string' && entry.nutrient.number.trim()) ||
    (typeof entry.nutrientNumber === 'string' && entry.nutrientNumber.trim()) || undefined;
  const id = typeof entry.nutrient?.id === 'number' ? entry.nutrient.id : typeof entry.nutrientId === 'number' ? entry.nutrientId : undefined;
  const unit = entry.nutrient?.unitName || entry.unitName || '';
  const raw = typeof entry.amount === 'number' ? entry.amount : typeof entry.value === 'number' ? entry.value : 0;
  return { id, number, unit, value: Number.isFinite(raw) && raw > 0 ? raw : 0 };
}

function extractCategory(raw: UsdaFoodPayload): string | undefined {
  const fc = raw.foodCategory as { description?: string } | string | undefined;
  if (typeof fc === 'string' && fc.trim()) return fc.trim();
  if (fc && typeof fc === 'object' && typeof fc.description === 'string' && fc.description.trim()) return fc.description.trim();
  const wweia = (raw.wweiaFoodCategory as { wweiaFoodCategoryDescription?: string } | undefined)?.wweiaFoodCategoryDescription?.trim();
  return wweia || (typeof raw.brandedFoodCategory === 'string' && raw.brandedFoodCategory.trim() ? raw.brandedFoodCategory.trim() : undefined);
}

export function parseUsdaFoodRecord(raw: UsdaFoodPayload, dataset: UsdaDatasetKind): CatalogFoodInput | null {
  const fdcId = raw.fdcId ?? raw.id;
  const rawName = (raw.description || raw.name || '').trim();
  if (typeof fdcId !== 'number' || !Number.isFinite(fdcId) || fdcId <= 0 || !rawName) return null;

  let calories = 0, protein = 0, carbs = 0, fat = 0, fiber = 0;
  const micros: Micronutrients = {};

  for (const entry of Array.isArray(raw.foodNutrients) ? raw.foodNutrients : []) {
    const { id: nutId, number: nutNum, unit, value } = extractNutrient(entry);
    if ((!nutId && !nutNum) || nutId === 1062 || nutNum === '268' || unit.toLowerCase() === 'kj') continue;

    if (nutId === 1008 || nutNum === '208' || nutId === 2047 || nutId === 2048) {
      if (calories === 0 || nutId === 1008 || nutNum === '208') calories = value;
    } else if (nutId === 1003 || nutNum === '203') protein = value;
    else if (nutId === 1004 || nutNum === '204') fat = value;
    else if (nutId === 1005 || nutNum === '205') carbs = value;
    else if (nutId === 1079 || nutNum === '291') fiber = value;
    else if (nutId === 2000 || nutId === 1063 || nutNum === '269' || nutNum === '269.3') {
      if (micros.sugarG === undefined || value > 0) micros.sugarG = round2(value);
    } else {
      const microKey = (nutId !== undefined ? MICRO_BY_ID[nutId] : undefined) ?? (nutNum ? MICRO_BY_NUM[nutNum] : undefined);
      if (microKey) micros[microKey] = round2(value);
    }
  }

  const nutrientsPerBasis: MacroNutrients = {
    calories: round2(calories), protein: round2(protein), carbs: round2(carbs), fat: round2(fat), fiber: round2(fiber),
  };
  const accuracyTier = ACCURACY_TIER[dataset];
  if (!passesMacroQualityGate(nutrientsPerBasis, accuracyTier)) return null;

  const brand = (raw.brandName || raw.brandOwner || '').trim() || undefined;
  const cleanName = cleanFoodDisplayName(rawName, brand);
  if (!cleanName) return null;

  const category = extractCategory(raw);
  const aliases = generateFoodAliases(rawName, cleanName);
  const basis = (raw.servingSizeUnit || '').trim().toLowerCase() === 'ml' ? 'per100ml' : 'per100g';
  const extractedPortions = extractUsdaPortions(raw);
  const servingWeightGrams = extractedPortions.length > 0
    ? extractedPortions[0].grams
    : typeof raw.servingSize === 'number' && Number.isFinite(raw.servingSize) && raw.servingSize > 0 ? round2(raw.servingSize) : undefined;

  const servingOptions = enrichServingOptions({ name: cleanName, category, basis, existingOptions: extractedPortions, servingWeightGrams });
  const canonicalId = `usda:${fdcId}`;
  const record: CatalogFoodInput = {
    id: canonicalId,
    barcode: normalizeBarcode(typeof raw.gtinUpc === 'string' ? raw.gtinUpc : undefined),
    source: 'usda',
    sourceProvider: `usda_${dataset}`,
    accuracyTier,
    region: 'US',
    ...(category ? { category } : {}),
    name: cleanName,
    ...(brand ? { brand } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    basis,
    servingSize: 100,
    servingUnit: basis === 'per100ml' ? 'ml' : 'g',
    ...(servingWeightGrams ? { servingWeightGrams } : {}),
    servingOptions,
    nutrientsPerBasis,
    micronutrientsPerBasis: micros,
    updatedAt: FIXED_TIMESTAMP,
    legacyIds: [`staple:${fdcId}`, canonicalId],
  };
  record.searchRank = computeSearchRank(record);
  return record;
}

function findJsonFileInDir(dir: string, pattern: RegExp): string | null {
  if (!fs.existsSync(dir)) return null;
  const match = fs.readdirSync(dir).find((e) => e.endsWith('.json') && pattern.test(e));
  return match ? path.join(dir, match) : null;
}

async function loadUsdaZipDataset(
  cfg: (typeof USDA_JSON_DATASETS)[number],
  usdaCacheDir: string,
  legacyCacheDir: string,
  options: AdapterLoadOptions
): Promise<CatalogFoodInput[]> {
  let jsonPath = findJsonFileInDir(usdaCacheDir, cfg.jsonPattern) || findJsonFileInDir(legacyCacheDir, cfg.jsonPattern);
  if (!jsonPath) {
    const downloaded = await downloadToCache(cfg.url, path.join(usdaCacheDir, cfg.zipName), {
      offlineOnly: options.offlineOnly,
      timeoutMs: options.timeoutMs ?? 30_000,
    });
    if (!downloaded || !extractZipFile(downloaded, usdaCacheDir)) return [];
    jsonPath = findJsonFileInDir(usdaCacheDir, cfg.jsonPattern);
  }
  if (!jsonPath || !fs.existsSync(jsonPath)) return [];

  try {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, unknown>;
    const list = Array.isArray(parsed[cfg.rootKey]) ? (parsed[cfg.rootKey] as UsdaFoodPayload[]) : [];
    const results: CatalogFoodInput[] = [];
    for (const raw of list) {
      const rec = parseUsdaFoodRecord(raw, cfg.dataset);
      if (rec) results.push(rec);
    }
    console.log(`[usda] Parsed ${results.length} records from ${cfg.dataset} (${path.basename(jsonPath)})`);
    return results;
  } catch (err) {
    console.warn(`[usda] Failed parsing ${jsonPath}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { current += '"'; i++; } else inQuotes = false;
      } else current += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { fields.push(current); current = ''; }
    else if (ch !== '\r') current += ch;
  }
  fields.push(current);
  return fields;
}

async function streamCsvFile(
  filePath: string,
  onRow: (cols: string[], headers: Map<string, number>) => boolean | void
): Promise<void> {
  const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let headers: Map<string, number> | null = null;
  try {
    for await (const line of rl) {
      if (!headers) {
        const cleaned = line.startsWith('\uFEFF') ? line.slice(1) : line;
        headers = new Map(parseCsvLine(cleaned).map((c, i) => [c.trim().toLowerCase(), i]));
        continue;
      }
      if (!line.trim()) continue;
      if (onRow(parseCsvLine(line), headers) === false) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

function findBrandedCsvFiles(dir: string): { brandedFood: string; food: string; foodNutrient: string } | null {
  if (!fs.existsSync(dir)) return null;
  const dirs = [dir, ...fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name))];
  for (const d of dirs) {
    const brandedFood = path.join(d, 'branded_food.csv');
    const food = path.join(d, 'food.csv');
    const foodNutrient = path.join(d, 'food_nutrient.csv');
    if (fs.existsSync(brandedFood) && fs.existsSync(food) && fs.existsSync(foodNutrient)) return { brandedFood, food, foodNutrient };
  }
  return null;
}

interface BrandedMeta {
  brand?: string; barcode: string; category?: string; servingSize: number; servingUnit: string; householdText?: string; description?: string;
}
interface BrandedNutrients {
  calories: number; protein: number; carbs: number; fat: number; fiber: number; sodiumMg?: number; sugarG?: number; saturatedFatG?: number;
}

const normKey = (brand: string | undefined, desc: string) =>
  `${(brand || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}::${desc.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;

export async function parseUsdaBrandedCsvDir(dir: string, maxItems = USDA_BRANDED_MAX_ITEMS): Promise<CatalogFoodInput[]> {
  if (maxItems <= 0) return [];
  const files = findBrandedCsvFiles(dir);
  if (!files) return [];

  const candidateCap = maxItems * 2;
  const candidates = new Map<number, BrandedMeta>();

  await streamCsvFile(files.brandedFood, (cols, h) => {
    const fdcIdIdx = h.get('fdc_id'), upcIdx = h.get('gtin_upc'), sizeIdx = h.get('serving_size');
    if (fdcIdIdx === undefined || upcIdx === undefined || sizeIdx === undefined) return false;
    const fdcId = Number(cols[fdcIdIdx]);
    if (!Number.isInteger(fdcId) || fdcId <= 0 || candidates.has(fdcId)) return;
    const barcode = normalizeBarcode(cols[upcIdx]);
    const servingSize = Number(cols[sizeIdx]);
    if (!barcode || !Number.isFinite(servingSize) || servingSize <= 0) return;

    const unitLower = (h.has('serving_size_unit') ? cols[h.get('serving_size_unit')!] || '' : '').trim().toLowerCase();
    if (unitLower && unitLower !== 'g' && unitLower !== 'grm' && unitLower !== 'ml') return;

    const getCol = (name: string) => (h.has(name) ? (cols[h.get(name)!] || '').trim() : '');
    const brand = getCol('brand_name') || getCol('brand_owner') || undefined;
    const category = getCol('branded_food_category') || undefined;
    const householdText = getCol('household_serving_fulltext') || undefined;
    candidates.set(fdcId, {
      ...(brand ? { brand } : {}), barcode, ...(category ? { category } : {}),
      servingSize, servingUnit: unitLower === 'ml' ? 'ml' : 'g', ...(householdText ? { householdText } : {}),
    });
    if (candidates.size >= candidateCap) return false;
  });
  if (candidates.size === 0) return [];

  const seenBrandNames = new Set<string>();
  await streamCsvFile(files.food, (cols, h) => {
    const fdcIdIdx = h.get('fdc_id'), descIdx = h.get('description');
    if (fdcIdIdx === undefined || descIdx === undefined) return false;
    const fdcId = Number(cols[fdcIdIdx]);
    const meta = candidates.get(fdcId);
    if (!meta) return;
    const description = (cols[descIdx] || '').trim();
    const key = normKey(meta.brand, description);
    if (!description || seenBrandNames.has(key)) { candidates.delete(fdcId); return; }
    seenBrandNames.add(key);
    meta.description = description;
  });
  for (const [fdcId, meta] of candidates) if (!meta.description) candidates.delete(fdcId);
  if (candidates.size === 0) return [];

  const nutrientsMap = new Map<number, BrandedNutrients>();
  await streamCsvFile(files.foodNutrient, (cols, h) => {
    const fdcIdIdx = h.get('fdc_id'), nutIdx = h.get('nutrient_id'), amtIdx = h.get('amount');
    if (fdcIdIdx === undefined || nutIdx === undefined || amtIdx === undefined) return false;
    const fdcId = Number(cols[fdcIdIdx]);
    if (!candidates.has(fdcId)) return;
    const amount = Number(cols[amtIdx]);
    if (!Number.isFinite(amount) || amount < 0) return;

    let entry = nutrientsMap.get(fdcId);
    if (!entry) { entry = { calories: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 }; nutrientsMap.set(fdcId, entry); }
    switch (Number(cols[nutIdx])) {
      case 1008: entry.calories = amount; break;
      case 1003: entry.protein = amount; break;
      case 1005: entry.carbs = amount; break;
      case 1004: entry.fat = amount; break;
      case 1079: entry.fiber = amount; break;
      case 1093: entry.sodiumMg = round2(amount); break;
      case 2000: entry.sugarG = round2(amount); break;
      case 1258: entry.saturatedFatG = round2(amount); break;
    }
  });

  const results: CatalogFoodInput[] = [];
  for (const [fdcId, meta] of candidates) {
    if (results.length >= maxItems) break;
    const rawNut = meta.description ? nutrientsMap.get(fdcId) : undefined;
    if (!rawNut || !meta.description) continue;

    const nutrientsPerBasis: MacroNutrients = {
      calories: round2(rawNut.calories), protein: round2(rawNut.protein), carbs: round2(rawNut.carbs), fat: round2(rawNut.fat), fiber: round2(rawNut.fiber),
    };
    if (!passesMacroQualityGate(nutrientsPerBasis, 3)) continue;

    const cleanName = cleanFoodDisplayName(meta.description, meta.brand);
    if (!cleanName) continue;

    const aliases = generateFoodAliases(meta.description, cleanName);
    const basis = meta.servingUnit === 'ml' ? 'per100ml' : 'per100g';
    const baseUnit: 'g' | 'ml' = basis === 'per100ml' ? 'ml' : 'g';
    const servingWeightGrams = round2(meta.servingSize);
    const existingOptions: FoodServingOption[] = [];
    const parsedHousehold = meta.householdText ? parseHouseholdServingText(meta.householdText) : null;

    if (parsedHousehold && parsedHousehold.count > 0 && parsedHousehold.unit && parsedHousehold.unit !== 'g' && parsedHousehold.unit !== 'ml') {
      const perUnitGrams = round2(meta.servingSize / parsedHousehold.count);
      if (perUnitGrams > 0) {
        existingOptions.push({ id: parsedHousehold.unit, label: `${parsedHousehold.unit} (${perUnitGrams}${baseUnit})`, unit: parsedHousehold.unit, grams: perUnitGrams, defaultAmount: 1 });
      }
    } else if (servingWeightGrams !== 100) {
      existingOptions.push({ id: 'serving', label: `serving (${servingWeightGrams}${baseUnit})`, unit: 'serving', grams: servingWeightGrams, defaultAmount: 1 });
    }

    const micros: Micronutrients = {};
    if (rawNut.sodiumMg !== undefined) micros.sodiumMg = rawNut.sodiumMg;
    if (rawNut.sugarG !== undefined) micros.sugarG = rawNut.sugarG;
    if (rawNut.saturatedFatG !== undefined) micros.saturatedFatG = rawNut.saturatedFatG;

    const canonicalId = `usda:${fdcId}`;
    const record: CatalogFoodInput = {
      id: canonicalId, barcode: meta.barcode, source: 'usda', sourceProvider: 'usda_branded', accuracyTier: 3, region: 'US',
      ...(meta.category ? { category: meta.category } : {}), name: cleanName, ...(meta.brand ? { brand: meta.brand } : {}),
      ...(aliases.length > 0 ? { aliases } : {}), basis, servingSize: 100, servingUnit: baseUnit, servingWeightGrams,
      servingOptions: enrichServingOptions({ name: cleanName, category: meta.category, basis, existingOptions, servingWeightGrams }),
      nutrientsPerBasis, micronutrientsPerBasis: micros, updatedAt: FIXED_TIMESTAMP, legacyIds: [`staple:${fdcId}`, canonicalId],
    };
    record.searchRank = computeSearchRank(record);
    results.push(record);
  }
  return results;
}

async function loadUsdaBrandedDataset(usdaCacheDir: string, options: AdapterLoadOptions): Promise<CatalogFoodInput[]> {
  const brandedDir = path.join(usdaCacheDir, 'branded');
  try {
    if (!findBrandedCsvFiles(brandedDir)) {
      const downloaded = await downloadStreamToCache(BRANDED_CSV_ZIP_URL, path.join(usdaCacheDir, 'branded_csv.zip'), {
        offlineOnly: options.offlineOnly,
        timeoutMs: options.timeoutMs ?? 300_000,
      });
      if (!downloaded || !extractZipFile(downloaded, brandedDir)) return [];
    }
    const records = await parseUsdaBrandedCsvDir(brandedDir, USDA_BRANDED_MAX_ITEMS);
    if (records.length > 0) console.log(`[usda] Parsed ${records.length} records from branded CSV slice`);
    return records;
  } catch (err) {
    console.warn(`[usda] Failed loading branded CSV slice: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

export const usdaAdapter: CatalogAdapter = {
  id: 'usda',
  name: 'USDA FoodData Central (Foundation, SR Legacy, FNDDS, Branded)',
  license: 'CC0-1.0 / Public Domain',
  async load(options: AdapterLoadOptions): Promise<CatalogFoodInput[]> {
    const usdaCacheDir = path.join(options.cacheDir, 'usda');
    const legacyCacheDir = path.join(os.tmpdir(), 'opencalory-usda');
    const results: CatalogFoodInput[] = [];
    for (const cfg of USDA_JSON_DATASETS) {
      results.push(...(await loadUsdaZipDataset(cfg, usdaCacheDir, legacyCacheDir, options)));
    }
    results.push(...(await loadUsdaBrandedDataset(usdaCacheDir, options)));
    return results;
  },
};
